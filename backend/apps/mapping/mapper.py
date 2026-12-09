"""The mapping orchestrator: profile -> detect kind -> exact/alias -> LLM.

Pipeline for one CSV (headers + safe local metadata only ever leave here):

1. ``profile_csv``     — local column metadata (dtype/null/distinct/shapes).
2. ``detect_kinds``    — reviewable source-entity kind (multi-entity aware).
3. exact/alias match   — deterministic resolution seeded from the documented
                         mappings in :mod:`apps.mapping.aliases` and the
                         canonical column names of the parsed schema.
4. Gemini              — ONLY the unresolved/ambiguous remainder goes to the
                         model, validated against the same mappable gate.
5. status assignment   — method (exact|alias|llm|manual|none) and status
                         (suggested|needs_review|...|unmapped) kept strictly
                         separate; confidence never implies approval.
6. collision detection — two source columns proposing one target: exact/alias
                         then highest confidence wins; the loser is flagged.

Failure behaviour: missing key, SDK absence, API errors, rate limits and
invalid model JSON never raise out of :func:`map_csv` — the LLM stage degrades
to ``needs_review`` rows carrying the (scrubbed) reason, while exact/alias
results are preserved.
"""

from __future__ import annotations

from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import logging
from typing import Any

from . import aliases as alias_mod
from .config import (
    LLM_CONFIDENCE_HIGH,
    LLM_CONFIDENCE_MIN,
    MAX_COLUMNS_PER_PROMPT,
    MAX_CONCURRENT_LLM_REQUESTS,
    scrub,
)
from .detect import KINDS, KindDetection, detect_kinds
from .llm import LLMClient, LLMError, LLMSuggestion, PendingColumn
from .models import (
    METHOD_ALIAS,
    METHOD_EXACT,
    METHOD_LLM,
    STATUS_NEEDS_REVIEW,
    STATUS_SUGGESTED,
    STATUS_UNMAPPED,
    AlternateTarget,
    Candidate,
    ColumnMapping,
    MappingResult,
)
from .profile import profile_csv
from .schema_catalog import MappableField, SchemaCatalog, get_catalog

_METHOD_RANK = {METHOD_EXACT: 0, METHOD_ALIAS: 1, METHOD_LLM: 3}
logger = logging.getLogger(__name__)


class _Cand:
    """Internal competing candidate before it becomes a public Candidate."""

    __slots__ = ("table", "column", "method", "requires", "decision_note", "entry", "field", "citation")

    def __init__(
        self,
        table: str,
        column: str,
        method: str,
        requires: tuple[str, ...] = (),
        decision_note: str | None = None,
        entry: alias_mod.AliasTarget | None = None,
        field: MappableField | None = None,
        citation: str = "",
    ) -> None:
        self.table = table
        self.column = column
        self.method = method
        self.requires = requires
        self.decision_note = decision_note
        self.entry = entry
        self.field = field
        self.citation = citation

    @property
    def qualified(self) -> tuple[str, str]:
        return (self.table, self.column)

    def to_candidate(self) -> Candidate:
        return Candidate(
            target_table=self.table,
            target_column=self.column,
            method=self.method,
            citation=self.citation,
        )


def map_csv(
    csv_path: str | Path,
    *,
    catalog: SchemaCatalog | None = None,
    use_llm: bool = True,
    llm_client: LLMClient | None = None,
    model: str | None = None,
    kind_override: str | None = None,
    retry_columns: list[str] | None = None,
    resume_document: dict | None = None,
    progress_callback=None,
) -> MappingResult:
    """Map one CSV's columns onto the canonical schema.

    Never raises for LLM problems — inspect ``result.llm_info["error"]`` and
    per-row ``review_note`` values instead.
    """
    catalog = catalog or get_catalog()
    profile = profile_csv(csv_path)
    retry = set(retry_columns) if retry_columns is not None else None
    if retry is not None and (not retry or retry - set(profile.columns)):
        raise ValueError('Retry columns must be nonempty uploaded column names.')
    detection = detect_kinds(profile.columns)

    if kind_override is not None:
        if kind_override not in KINDS:
            raise ValueError(f"unknown kind {kind_override!r}; expected one of {', '.join(KINDS)}")
        detection.override = kind_override
    kind = detection.effective_kind

    prompt_metadata = {
        item["name"]: item for item in profile.to_prompt_metadata()
    }

    mappings: list[ColumnMapping] = []
    pending: list[PendingColumn] = []
    completed = set((resume_document or {}).get('mapping_progress', {}).get('completed_columns', []))
    previous = {item['source_column']: item for item in (resume_document or {}).get('mappings', [])}

    for column in profile.columns:
        if column in completed and column in previous:
            mappings.append(ColumnMapping.from_dict(previous[column]))
            continue
        resolved, pending_payload = _resolve_deterministic(
            column, kind, catalog, accepted_kinds=detection.tied_kinds
        )
        if retry is not None and column not in retry:
            if resolved is not None:
                mappings.append(resolved)
            continue
        # A retried column runs the whole pipeline: name rules first, AI only
        # when the rules cannot settle it.
        if resolved is not None:
            mappings.append(resolved)
        else:
            pending_payload.metadata = prompt_metadata.get(
                column, {"name": column, "inferred_dtype": "unknown"}
            )
            pending.append(pending_payload)

    llm_info: dict[str, Any] = {
        "model": None,
        "used": False,
        "columns_sent": 0,
        "invalid_discarded": 0,
        "dataset_kind_opinion": None,
        "error": None,
    }

    detection.resolved_context = {
        m.source_column: f"{m.target_table}.{m.target_column}"
        for m in mappings
        if m.target_table and m.target_column
    }

    last_published_document = None

    def publish(snapshot, info, failed, active_columns=None, preserve=False):
        nonlocal last_published_document
        if progress_callback is None:
            return
        if preserve and last_published_document is not None:
            document = {**last_published_document, 'mapping_progress': {
                **last_published_document['mapping_progress'], 'active_columns': list(active_columns or []),
                'state': 'running'}}
            progress_callback(document)
            last_published_document = document
            return
        by_name = {item.source_column: item for item in snapshot}
        ordered = [by_name.get(name, ColumnMapping(source_column=name, review_note='pending: not attempted')) for name in profile.columns]
        finished = [item.source_column for item in ordered if item.ai_attempts > 0 or
            ((item.has_target and item.status != STATUS_UNMAPPED) or (item.review_note or '').startswith('unsupported_schema:'))]
        document = MappingResult(source_file=Path(csv_path).name, row_count=profile.row_count,
            source_columns=list(profile.columns), source_profile={'kind_detection': detection.to_dict()},
            llm_info=dict(info), mappings=ordered).to_dict()
        document['mapping_progress'] = {'completed_columns': finished, 'failed_columns': list(failed),
            'pending_columns': [name for name in profile.columns if name not in finished],
            'active_columns': list(active_columns or []),
            'state': 'running' if any(name not in finished for name in profile.columns) else 'completed'}
        progress_callback(document)
        last_published_document = document

    if pending:
        _run_llm_stage(
            pending,
            mappings=mappings,
            catalog=catalog,
            detection=detection,
            use_llm=use_llm,
            llm_client=llm_client,
            model=model,
            llm_info=llm_info,
            on_group=publish if progress_callback else None,
            priority_columns=set((resume_document or {}).get('mapping_progress', {}).get('failed_columns', [])),
        )

    _flag_collisions(mappings)

    source_profile = {
        "kind_detection": detection.to_dict(),
        "column_profiles": [p.to_dict() for p in profile.column_profiles.values()],
    }
    return MappingResult(
        source_file=Path(csv_path).name,
        row_count=profile.row_count,
        source_columns=list(profile.columns),
        source_profile=source_profile,
        llm_info=llm_info,
        mappings=mappings,
    )


# ---------------------------------------------------------------------------
# Stage 3: deterministic resolution (exact name match + documented aliases)
# ---------------------------------------------------------------------------
# File kinds that own dedicated tables. In these files a column whose only
# candidates belong to other tables is sent to the LLM rather than forced.
_SPECIALISED_KINDS = frozenset({"messages", "events", "campaigns", "coupons", "holidays", "promotions"})


def _resolve_deterministic(
    source_column: str,
    kind: str,
    catalog: SchemaCatalog,
    accepted_kinds: frozenset[str] | None = None,
) -> tuple[ColumnMapping | None, PendingColumn]:
    """Return (resolved mapping | None, pending payload).

    When the mapping is None the column must go to the LLM stage; the payload
    then carries any pre-validated candidates (deterministic ambiguity).

    ``accepted_kinds`` holds every kind tied for the top detection score. A
    candidate survives when it fits ANY of them, so a tied (mixed) file never
    has its kind decided by dictionary order; competing survivors go to the
    LLM as validated candidates instead.
    """
    accepted_kinds = accepted_kinds or frozenset({kind})
    norm = alias_mod.normalize(source_column)
    cands: dict[tuple[str, str], _Cand] = {}

    for field_ in catalog.exact_matches(norm):
        cands[(field_.table, field_.column)] = _Cand(
            table=field_.table,
            column=field_.column,
            method=METHOD_EXACT,
            requires=field_.requires,
            field=field_,
            citation=f"canonical column name equals source ({field_.provenance})",
        )

    for entry in alias_mod.lookup(source_column):
        key = (entry.table, entry.column)
        existing = cands.get(key)
        if existing is not None:
            # Same target found by BOTH rules: keep the `exact` label but adopt
            # the documented alias metadata, so a decision note / calculation
            # requirement is never lost to a normalized-name collision
            # (e.g. a source column literally named 'coupon_discount').
            if existing.method == METHOD_EXACT and existing.entry is None:
                existing.entry = entry
                existing.requires = tuple(dict.fromkeys([*existing.requires, *entry.requires]))
                existing.decision_note = existing.decision_note or entry.decision_note
            continue
        cands[key] = _Cand(
            table=entry.table,
            column=entry.column,
            method=METHOD_ALIAS,
            requires=entry.requires,
            decision_note=entry.decision_note,
            entry=entry,
            citation=entry.citation,
        )

    if not cands:
        return None, PendingColumn(source_column=source_column, metadata={})

    # Fold: a candidate another candidate's alias entry declares as an
    # ALTERNATE is not a competitor — it is the documented case of one source
    # column feeding a second table (e.g. customer_id -> customers roster AND
    # coupon_redemptions.customer_id), persisted via the primary + alternates.
    original = dict(cands)
    owned_alternates: set[tuple[str, str]] = set()
    for cand in cands.values():
        if cand.entry is not None:
            owned_alternates.update((a.table, a.column) for a in cand.entry.alternates)
    folded = {
        key: cand
        for key, cand in cands.items()
        if key not in owned_alternates or cand.entry is not None
    }
    if folded:
        cands = folded

    def kind_ok(cand: _Cand) -> bool:
        entry_kinds = cand.entry.kinds if cand.entry is not None else None
        return any(alias_mod.kind_matches(k, cand.table, entry_kinds) for k in accepted_kinds)

    surviving = [cand for cand in cands.values() if kind_ok(cand)]

    if len(surviving) == 1:
        return _build_resolved(source_column, surviving[0], kind), PendingColumn(source_column, {})
    if len(surviving) == 0:
        surviving = [cand for cand in original.values() if kind_ok(cand)]
    if len(surviving) == 1:
        return _build_resolved(source_column, surviving[0], kind), PendingColumn(source_column, {})
    if len(surviving) > 1:
        # Bare name-equality can collide across tables (e.g. week_no exists in
        # both orders and causal_data). When exactly ONE survivor is backed by
        # a documented alias entry, that documented evidence wins.
        documented = [cand for cand in surviving if cand.entry is not None]
        if len(documented) == 1:
            surviving = documented
    if len(surviving) == 1:
        return _build_resolved(source_column, surviving[0], kind), PendingColumn(source_column, {})
    if not surviving and accepted_kinds & _SPECIALISED_KINDS:
        # Every candidate belongs to a table that does not fit this file's
        # specialised kind (e.g. `category` in a messages file only names
        # products.category). Do not force it: hand the rejected options to
        # the LLM, which sees the whole file and may also answer "no target".
        # Retail kinds (customers/orders/products/transactions) routinely mix
        # entities in one file, so they keep the honest-ambiguity fallback.
        return None, PendingColumn(
            source_column=source_column,
            metadata={},
            candidates=[c.to_candidate().to_dict() for c in original.values()],
        )
    if not surviving:
        surviving = list(original.values())  # filter too strict -> honest ambiguity
    if len(surviving) > 1:
        return None, PendingColumn(
            source_column=source_column,
            metadata={},
            candidates=[c.to_candidate().to_dict() for c in surviving],
        )
    return _build_resolved(source_column, surviving[0], kind), PendingColumn(source_column, {})


def _build_resolved(
    source_column: str, cand: _Cand, kind: str
) -> ColumnMapping:
    entry = cand.entry
    requires = list(cand.requires)
    alternates: list[AlternateTarget] = []
    if entry is not None:
        for alt in entry.alternates:
            if kind_applicable(kind, alt.kinds):
                alternates.append(
                    AlternateTarget(
                        target_table=alt.table,
                        target_column=alt.column,
                        requires=list(alt.requires),
                        citation=alt.citation,
                    )
                )

    if cand.method == METHOD_EXACT:
        field_ = cand.field
        assert field_ is not None
        explanation = (
            f"Exact match: source name equals canonical column "
            f"{field_.qualified} ({field_.provenance}, {field_.sql_type})."
        )
        if field_.kind == "relationship":
            explanation += f" {field_.citation}."
    else:
        explanation = f"Documented alias: {cand.citation}."

    # Status rules (method/status strictly separate from approval):
    #   decision entanglement or calculation params -> always needs_review
    #   plain exact/alias (incl. relationship resolution) -> suggested
    status = STATUS_SUGGESTED
    if cand.decision_note:
        status = STATUS_NEEDS_REVIEW
        explanation += " See decision_note."
    elif "calculation" in requires:
        status = STATUS_NEEDS_REVIEW
        explanation += " Requires calculation — needs review."

    return ColumnMapping(
        source_column=source_column,
        target_table=cand.table,
        target_column=cand.column,
        method=cand.method,
        status=status,
        confidence=None,  # confidence is an LLM concept only
        explanation=explanation,
        requires=requires,
        decision_note=cand.decision_note,
        alternate_targets=alternates,
        candidates=[],
    )


def kind_applicable(kind: str, entry_kinds: frozenset[str] | None) -> bool:
    """Alternate-target scoping: unknown kind keeps everything (informational)."""
    if entry_kinds is None or kind == "unknown":
        return True
    return kind in entry_kinds


# ---------------------------------------------------------------------------
# Stage 4: LLM for the remainder
# ---------------------------------------------------------------------------
def _run_llm_stage(
    pending: list[PendingColumn],
    *,
    mappings: list[ColumnMapping],
    catalog: SchemaCatalog,
    detection: KindDetection,
    use_llm: bool,
    llm_client: LLMClient | None,
    model: str | None,
    llm_info: dict[str, Any],
    on_group=None,
    priority_columns=None,
) -> None:
    client: LLMClient | None = llm_client
    stage_error: str | None = None

    if client is None and use_llm:
        try:
            from .llm import make_client

            client = make_client(model=model)
        except LLMError as exc:
            stage_error = f"llm_unavailable: {scrub(str(exc))}"

    if client is None and stage_error is None:
        stage_error = "llm_skipped: LLM stage disabled (--no-llm)"

    suggestions: dict[str, LLMSuggestion] = {}
    attempts: dict[str, int] = {}
    column_errors = {}

    def annotate(row):
        row.ai_attempts = attempts.get(row.source_column, 0)
        failure = column_errors.get(row.source_column)
        if failure is not None:
            row.ai_outcome = 'request_failed'
            row.ai_error_code = getattr(failure, 'http_status', None)
            row.ai_message = f'AI request failed after {row.ai_attempts} attempt(s). Retry this field.'
            row.review_note = f'llm_error: {scrub(str(failure))}'
        elif stage_error and stage_error.startswith('llm_unavailable:') and not row.ai_attempts:
            row.ai_outcome = 'request_failed'
            row.ai_message = 'AI mapping is unavailable. Check the provider configuration and retry.'
        else:
            row.ai_outcome = row.outcome
            row.ai_message = row.explanation
        return row


    if stage_error is None:
        assert client is not None
        llm_info["model"] = getattr(client, "model", model)
        llm_info["used"] = True
        chunks = [pending[start:start + MAX_COLUMNS_PER_PROMPT]
                  for start in range(0, len(pending), MAX_COLUMNS_PER_PROMPT)]
        retry_first = [chunk for chunk in chunks if chunk[0].source_column in (priority_columns or set())]
        remaining = [chunk for chunk in chunks if chunk[0].source_column not in (priority_columns or set())]
        from .config import llm_parallel
        parallel = llm_parallel()  # one group of 5 per Gemini key, run side by side
        groups = ([retry_first] if retry_first else []) + [remaining[start:start + parallel]
                  for start in range(0, len(remaining), parallel)]
        processed_names = set()
        with ThreadPoolExecutor(max_workers=parallel) as pool:
            for group_index, group in enumerate(groups):
                logger.info('AI mapping: starting group %s with %s concurrent column requests.',
                            group_index + 1, len(group))
                if on_group:
                    on_group([*mappings], dict(llm_info), [],
                             active_columns=[column.source_column for chunk in group for column in chunk],
                             preserve=True)
                futures = [pool.submit(client.suggest, chunk, catalog, detection) for chunk in group]
                # Await every response, including retries, before the next group.
                # Aggregate in source order so completion timing cannot change results.
                for chunk, future in zip(group, futures):
                    llm_info["columns_sent"] += len(chunk)
                    try:
                        outcome = future.result()
                    except LLMError as exc:
                        for column in chunk:
                            attempts[column.source_column] = getattr(exc, 'attempts', 1)
                            column_errors[column.source_column] = exc
                        stage_error = f"llm_error: {scrub(str(exc))}"
                        continue
                    for column in chunk:
                        attempts[column.source_column] = outcome.attempts
                    allowed = {column.source_column for column in chunk}
                    for suggestion in outcome.suggestions:
                        if suggestion.source_column in allowed:
                            suggestions[suggestion.source_column] = suggestion
                    if outcome.dataset_kind:
                        llm_info["dataset_kind_opinion"] = outcome.dataset_kind
                        if detection.override is None and outcome.dataset_kind != detection.primary:
                            detection.review_required = True
                if on_group:
                    processed_names.update(column.source_column for chunk in group for column in chunk)
                    checkpoint_rows = []
                    failed = []
                    for column in pending:
                        if column.source_column not in processed_names:
                            continue
                        row = _mapping_from_suggestion(column, suggestions.get(column.source_column), catalog=catalog,
                            detection=detection, llm_info=dict(llm_info))
                        annotate(row)
                        checkpoint_rows.append(row)
                        if not ((row.has_target and row.status != STATUS_UNMAPPED) or
                                (row.review_note or '').startswith('unsupported_schema:')):
                            failed.append(column.source_column)
                    if failed and not stage_error:
                        stage_error = 'ai_uncertain: some columns still need review after bounded attempts'
                    snapshot_info = {**llm_info, 'error': stage_error}
                    on_group([*mappings, *checkpoint_rows], snapshot_info, failed, active_columns=[])
                if stage_error:
                    logger.warning('AI mapping: group %s settled; exhausted columns need review. Continuing to the next group.', group_index + 1)
                logger.info('AI mapping: group %s completed; next group may start.',
                            group_index + 1)

    if stage_error is not None:
        llm_info["error"] = stage_error

    first_new_mapping = len(mappings)
    for pending_column in pending:
        if pending_column.source_column in suggestions:
            mappings.append(
                _mapping_from_suggestion(
                    pending_column,
                    suggestions[pending_column.source_column],
                    catalog=catalog,
                    detection=detection,
                    llm_info=llm_info,
                )
            )

        elif pending_column.source_column in column_errors or (stage_error and stage_error.startswith(('llm_unavailable:', 'llm_skipped:'))):
            # LLM could not answer — human decision required, never invented.
            mappings.append(
                ColumnMapping(
                    source_column=pending_column.source_column,
                    method="none",
                    status=STATUS_NEEDS_REVIEW,
                    confidence=None,
                    explanation=(
                        "Not resolved automatically (LLM stage unavailable). "
                        "Set a target manually in review or re-run with the API key."
                    ),
                    candidates=[Candidate.from_dict(c) for c in pending_column.candidates],
                    review_note=stage_error,
                )
            )
        else:
            # LLM ran but did not answer for this column.
            mappings.append(
                _mapping_from_suggestion(
                    pending_column, None, catalog=catalog, detection=detection, llm_info=llm_info
                )
            )


    for mapping in mappings[first_new_mapping:]:
        annotate(mapping)


# products.* targets an event file must not fill -> events column ("" = decided by dtype).
_EVENT_PRODUCT_DETAILS = {"brand": "brand", "unit_price": "price", "category": "", "name": ""}


def _mapping_from_suggestion(
    pending_column: PendingColumn,
    suggestion: LLMSuggestion | None,
    *,
    catalog: SchemaCatalog,
    detection: KindDetection,
    llm_info: dict[str, Any],
) -> ColumnMapping:
    candidates = [Candidate.from_dict(c) for c in pending_column.candidates]

    # --- no / null answer -------------------------------------------------
    if suggestion is None or (not suggestion.target_table and not suggestion.target_column):
        explanation = (
            suggestion.explanation
            if suggestion is not None and suggestion.explanation
            else "No canonical target found for this column."
        )
        if suggestion is not None and suggestion.resolution == 'unsupported_schema':
            return ColumnMapping(source_column=pending_column.source_column, method='none', status=STATUS_UNMAPPED,
                explanation=explanation, review_note='unsupported_schema: AI found no suitable current schema target',
                ai_outcome='no_schema_match', ai_message=explanation)
        if candidates:
            return ColumnMapping(
                source_column=pending_column.source_column,
                method="none",
                status=STATUS_NEEDS_REVIEW,
                confidence=None,
                explanation=explanation,
                candidates=candidates,
                review_note="ambiguous: multiple documented targets — pick one in review",
            )
        return ColumnMapping(
            source_column=pending_column.source_column,
            method="none",
            status=STATUS_UNMAPPED,
            confidence=None,
            explanation=explanation + " Left unmapped — no target invented.",
            review_note='unsupported_schema: AI found no suitable current schema target' if suggestion is not None and suggestion.resolution == 'unsupported_schema' else 'ai_uncertain: no reliable mapping was established',
        )

    # --- answer that must pass the schema gate ---------------------------
    field_ = catalog.validate(suggestion.target_table, suggestion.target_column)
    if field_ is None:
        llm_info["invalid_discarded"] = llm_info.get("invalid_discarded", 0) + 1
        return ColumnMapping(
            source_column=pending_column.source_column,
            method="none",
            status=STATUS_UNMAPPED,
            confidence=None,
            explanation=suggestion.explanation or "Discarded non-canonical suggestion.",
            review_note=(
                "invalid_target_discarded: Gemini proposed "
                f"{suggestion.target_table}.{suggestion.target_column}, which is not an "
                "upload-mappable canonical field"
            ),
        )

    # Safety net: an event file's product details belong to the event, not the
    # products table (several events per product would conflict at import).
    moved_from = None
    if detection.effective_kind == "events" and field_.table == "products" and field_.column in _EVENT_PRODUCT_DETAILS:
        if field_.column == "name":
            return ColumnMapping(
                source_column=pending_column.source_column,
                method="none",
                status=STATUS_NEEDS_REVIEW,
                confidence=None,
                explanation=(suggestion.explanation or "") + " products.name is not filled from an event file; "
                "choose an events field or Skip.",
                review_note="ai_uncertain: event files do not fill products.name",
            )
        numeric = (pending_column.metadata or {}).get("inferred_dtype") == "integer"
        column = _EVENT_PRODUCT_DETAILS[field_.column] or ("category_id" if numeric else "category_code")
        moved = catalog.validate("events", column)
        if moved is not None:
            moved_from, field_ = field_.qualified, moved

    confidence = max(0.0, min(1.0, float(suggestion.confidence)))
    if confidence < LLM_CONFIDENCE_MIN:
        return ColumnMapping(
            source_column=pending_column.source_column,
            target_table=field_.table,
            target_column=field_.column,
            method=METHOD_LLM,
            status=STATUS_UNMAPPED,
            confidence=round(confidence, 2),
            explanation=suggestion.explanation
            or "Confidence below the accept threshold — not proposed.",
            review_note=f"low_confidence: {confidence:.2f} < {LLM_CONFIDENCE_MIN:.2f}",
        )

    # Adopt documented context when the model lands on an alias target. Extra
    # requirements come only from aliases for this column's own name.
    requires = list(dict.fromkeys([*field_.requires, *alias_mod.alias_requires(
        pending_column.source_column, field_.table, field_.column)]))
    decision_note: str | None = None
    alternates: list[AlternateTarget] = []
    entry = alias_mod.alias_index_by_target().get((field_.table, field_.column))
    if entry is not None:
        decision_note = entry.decision_note
        for alt in entry.alternates:
            if kind_applicable(detection.effective_kind, alt.kinds):
                alternates.append(
                    AlternateTarget(
                        target_table=alt.table,
                        target_column=alt.column,
                        requires=list(alt.requires),
                        citation=alt.citation,
                    )
                )

    explanation = (
        suggestion.explanation
        or f"Gemini mapped {pending_column.source_column} to {field_.qualified}."
    )
    if moved_from:
        explanation += f" Moved from {moved_from}: in an event file, product details belong to the event."
    if entry is not None:
        explanation += f" Documented: {entry.citation}."

    was_ambiguous = bool(candidates)
    if decision_note or "calculation" in requires or was_ambiguous:
        status = STATUS_NEEDS_REVIEW
    else:
        status = STATUS_SUGGESTED if confidence >= LLM_CONFIDENCE_HIGH else STATUS_NEEDS_REVIEW

    return ColumnMapping(
        source_column=pending_column.source_column,
        target_table=field_.table,
        target_column=field_.column,
        method=METHOD_LLM,
        status=status,
        confidence=round(confidence, 2),
        explanation=explanation,
        requires=requires,
        decision_note=decision_note,
        alternate_targets=alternates,
        candidates=candidates,
    )


# ---------------------------------------------------------------------------
# Stage 6: two source columns wanting one target
# ---------------------------------------------------------------------------
COLLISION_NOTE = "target_collision:"


def flag_document_collisions(document: dict) -> dict:
    """Re-check a stored mapping document for two columns sharing one target.

    Used after retries merge new rows into a document: clears stale collision
    notes first, then flags the weaker row of each clash. Row dicts keep every
    other key unchanged.
    """
    rows = [dict(row) for row in document.get("mappings", [])]
    for row in rows:
        if (row.get("review_note") or "").startswith(COLLISION_NOTE):
            row["review_note"] = None
            if row.get("status") == STATUS_NEEDS_REVIEW and row.get("target_table") and row.get("target_column"):
                row["status"] = STATUS_SUGGESTED
    models = [ColumnMapping.from_dict(row) for row in rows]
    _flag_collisions(models)
    for row, model in zip(rows, models):
        row["status"], row["review_note"] = model.status, model.review_note
    return {**document, "mappings": rows}


def _flag_collisions(mappings: list[ColumnMapping]) -> None:
    by_target: dict[tuple[str, str], list[ColumnMapping]] = {}
    for mapping in mappings:
        if mapping.has_target and mapping.status != STATUS_UNMAPPED:
            by_target.setdefault((mapping.target_table, mapping.target_column), []).append(mapping)

    for group in by_target.values():
        if len(group) < 2:
            continue
        winner = min(  # best method first (exact < alias < llm), then highest confidence
            group,
            key=lambda m: (_METHOD_RANK.get(m.method, 9), -(m.confidence or 0.0)),
        )
        for mapping in group:
            if mapping is winner:
                continue
            mapping.status = STATUS_NEEDS_REVIEW
            mapping.review_note = (
                f"target_collision: {winner.target_table}.{winner.target_column} is also "
                f"proposed for '{winner.source_column}' — keep one in review"
            )
