"""Links between uploaded files, derived from the schema's own relationships.

A source column such as "Customer ID" is usually mapped to its own table
(customers.source_customer_id). That creates or finds the customer, but it
does not say which customer an order belongs to: that needs the link column
orders.customer_id. These helpers find such missing links so the user can
add them in Review, and list every required link or field still missing.
They never change a mapping by themselves.
"""
from apps.mapping.schema_catalog import get_catalog, INGESTIBLE_TABLES
from decimal import DecimalException

from .compiler import NATURAL, DEFAULTS, FALSE_FIELDS, CHANNELS, blank, convert, fetch_many, read_file

SYSTEM_LINKS = {"store_id", "workflow_execution_id"}  # set by the platform, never by an upload
FILLED_BY_IMPORT = {"id", "store_id", "created_at", "updated_at"}


def _mapped_targets(file, decisions=None):
    """{(table, column): source column} for the file's current mapping choices."""
    decisions = decisions or {}
    rejected = set(decisions.get("reject") or [])
    approved_only = bool(file.approved_document)
    document = file.approved_document or file.document or {}
    targets = {}
    for item in document.get("mappings") or []:
        table, column, source = item.get("target_table"), item.get("target_column"), item.get("source_column")
        if not table or not column or not source or source in rejected:
            continue
        if item.get("status") == "rejected" or (approved_only and item.get("status") != "approved"):
            continue
        targets[(table, column)] = source
    for corrected in decisions.get("set_targets") or []:
        source, table, column = corrected.get("source_column"), corrected.get("target_table"), corrected.get("target_column")
        # A corrected column has exactly one target: drop its previous one.
        targets = {key: value for key, value in targets.items() if value != source}
        if source and table and column:
            targets[(table, column)] = source
    for binding in decisions.get("bindings") or []:
        source, table, column = binding.get("source_column"), binding.get("target_table"), binding.get("target_column")
        if source and table and column:
            targets[(table, column)] = source
    return targets


def suggest_links(file, decisions=None):
    """Missing links whose parent ID column is present in this same file.

    Returns {"links": [...], "ambiguous": [...]}. A link is suggested only when
    exactly one link column of a table points to that parent; otherwise the
    user must choose, so it is reported as ambiguous and never guessed.
    """
    catalog = get_catalog()
    targets = _mapped_targets(file, decisions)
    parent_sources = {table: source for (table, column), source in targets.items() if NATURAL.get(table) == column}
    tables = [table for table in INGESTIBLE_TABLES if table != "holidays" and any(t == table for t, _ in targets)]
    links, ambiguous = [], []
    for table in tables:
        by_parent = {}
        for column, spec in catalog.tables[table].items():
            if spec.fk_reference and column not in SYSTEM_LINKS and spec.fk_reference != table:
                by_parent.setdefault(spec.fk_reference, []).append(column)
        for parent, columns in by_parent.items():
            source = parent_sources.get(parent)
            if source is None or any((table, column) in targets for column in columns):
                continue
            if len(columns) > 1:
                ambiguous.append({"source_column": source, "target_table": table, "options": sorted(columns), "parent_table": parent})
                continue
            column = columns[0]
            links.append({"source_column": source, "target_table": table, "target_column": column, "parent_table": parent,
                          "required": not catalog.tables[table][column].nullable})
    return {"links": links, "ambiguous": ambiguous}


def _filled_by_import(table, column):
    return (column in FILLED_BY_IMPORT or (table == "order_items" and column in DEFAULTS)
            or (table == "message_sends" and column in FALSE_FIELDS))


def missing_requirements(selected, unsaved=None):
    """Every required link or field that no file in the batch provides.

    ``selected`` is [(file, decisions, assignments)] with assignments from
    compiler.selection. Gaps in a table that the batch fills with real data
    are blockers. A table only mentioned by its source ID may refer to records
    saved by an earlier upload: ``unsaved`` gives, per such table, how many of
    the mentioned IDs are not saved yet. If none are new there is no issue; if
    some are, they would be created without the field, so it is a blocker.
    Without that count the gap is only a warning.
    """
    unsaved = unsaved or {}
    catalog = get_catalog()
    provided, files_by_table, filled = {}, {}, set()
    suggestions, channel_files = {}, []
    for file, decisions, assignments in selected:
        for table, column in assignments:
            provided.setdefault(table, set()).add(column)
            names = files_by_table.setdefault(table, [])
            if file.original_name not in names:
                names.append(file.original_name)
            if column != NATURAL.get(table):
                filled.add(table)
        for link in suggest_links(file, decisions)["links"]:
            suggestions.setdefault((link["target_table"], link["target_column"]), []).append((file.original_name, link["source_column"]))
        if ("message_sends", "channel") in _mapped_targets(file, decisions):
            channel_files.append(file.original_name)
    issues = []
    for table in INGESTIBLE_TABLES:
        if table == "holidays" or table not in provided:
            continue
        for column, spec in catalog.tables[table].items():
            if spec.nullable or column in provided[table] or _filled_by_import(table, column):
                continue
            files = ", ".join(files_by_table[table])
            if table in filled:
                severity = "blocker"
            elif table in unsaved:
                if not unsaved[table]:
                    continue  # every mentioned record is already saved
                severity = "blocker"
            else:
                severity = "warning"
            auto_fix = False
            if spec.fk_reference:
                found = suggestions.get((table, column)) or []
                auto_fix = bool(found)
                fix = (" ".join(f"In {name}, add the relationship {source} → {table}.{column}." for name, source in found) if found else
                       f"Map the column that holds the {spec.fk_reference} ID to {table}.{column}, or add it as a relationship.")
                message = f"{table} rows from {files} are not linked to {spec.fk_reference} ({table}.{column} is required)."
            elif (table, column) == ("message_sends", "channel_norm") and channel_files:
                auto_fix = True
                fix = f"In {', '.join(channel_files)}, add the calculation Normalize channel → message_sends.channel_norm from the channel column."
                message = f"No file provides {table}.{column}, which is required for {table} rows from {files}."
            else:
                fix = f"Map a column to {table}.{column}."
                message = f"No file provides {table}.{column}, which is required for {table} rows from {files}."
            if table not in filled and unsaved.get(table):
                message += f" {unsaved[table]} of the {table} IDs mentioned are new and would be created without it."
            elif severity == "warning":
                message += " This only matters for records that are not already saved."
            issues.append({"table": table, "column": column, "kind": "link" if spec.fk_reference else "field",
                           "severity": severity, "files": files_by_table[table], "message": message, "fix": fix,
                           "auto_fix": auto_fix})
    return issues


def unknown_holidays(file, assignments):
    """Rows of a file whose holiday is not in the shared holiday calendar.

    Holidays are shared reference data: preprocessing only accepts rows that
    already exist. This repeats its conversion and lookup so Review can say so
    before preprocessing runs. Returns the number of rows that would fail.
    """
    columns = {column: assignment["sources"][0] for (table, column), assignment in assignments.items()
               if table == "holidays" and assignment.get("operation") == "value"}
    if not columns:
        return 0
    specs = get_catalog().tables["holidays"]
    failed, keys = 0, []
    for row in read_file(file):
        values = {}
        try:
            for column, source in columns.items():
                values[column] = convert(row.get(source), specs[column])
        except (ValueError, TypeError, DecimalException, OverflowError):
            failed += 1
            continue
        if all(value is None for value in values.values()):
            continue  # an empty row is ignored by preprocessing too
        if values.get("date") is None or values.get("holiday") is None:
            failed += 1
            continue
        keys.append((str(values["date"]), values["holiday"]))
    if keys:
        known = {(str(row["date"]), row["holiday"]) for row in fetch_many("holidays", "date", [key[0] for key in keys])}
        failed += sum(key not in known for key in keys)
    return failed


def mentioned_only(selected):
    """Tables the batch only mentions by source ID: {table: [(file, source column)]}."""
    filled, mentions = set(), {}
    for file, _, assignments in selected:
        for (table, column), assignment in assignments.items():
            if table == "holidays":
                continue
            if column != NATURAL.get(table):
                filled.add(table)
            else:
                mentions.setdefault(table, []).append((file, assignment["sources"][0]))
    return {table: places for table, places in mentions.items() if table not in filled}


def channel_fix(file, decisions):
    """The channel_norm calculation for a message file, if it is safe to add.

    Returns (calculation or None, reason it needs the user or None). The
    calculation is added only when every channel value is one preprocessing
    understands, so it can never make preprocessing fail.
    """
    decisions = decisions or {}
    targets = _mapped_targets(file, decisions)
    if not any(table == "message_sends" for table, _ in targets):
        return None, None
    if ("message_sends", "channel_norm") in targets or any(
            item.get("target_column") == "channel_norm" for item in decisions.get("calculations") or []):
        return None, None
    column = targets.get(("message_sends", "channel"))
    if column is None:
        return None, f"{file.original_name}: map the column that holds the message channel to message_sends.channel first."
    values = [row.get(column) for row in read_file(file)]
    missing = sum(blank(value) for value in values)
    unknown = sorted({str(value).strip().lower() for value in values if not blank(value)} - set(CHANNELS))
    if missing or unknown:
        problems = ([f"{missing} row(s) have no channel"] if missing else []) + (
            [f"unknown channel value(s): {', '.join(unknown[:10])}"] if unknown else [])
        return None, (f"{file.original_name}: {'; '.join(problems)}. Supported: {', '.join(sorted(CHANNELS))}. "
                      "Fix these values, then add the channel calculation.")
    return {"operation": "channel_norm", "source_columns": [column], "target_table": "message_sends",
            "target_column": "channel_norm"}, None


def auto_links(file):
    """Links and the channel calculation, worked out when a file finishes mapping.

    Stored in the file document as ``links`` so Review starts with them set;
    anything that needs a person is listed in ``needs_you``, never guessed.
    """
    suggestions = suggest_links(file)
    needs_you = [f"Choose how {choice['source_column']} links {choice['target_table']} to {choice['parent_table']} "
                 f"({' or '.join(choice['options'])})." for choice in suggestions["ambiguous"]]
    try:
        calculation, reason = channel_fix(file, {})
    except Exception:  # unreadable file: preprocessing reports it properly
        calculation, reason = None, None
    if reason:
        needs_you.append(reason)
    targets = _mapped_targets(file)
    linked = {(link["target_table"], link["target_column"]) for link in suggestions["links"]}
    for table in sorted({table for table, _ in targets}):
        key = NATURAL.get(table)
        if key and (table, key) not in targets and (table, key) not in linked:
            needs_you.append(f"{file.original_name} fills {table} but has no ID column for it ({table}.{key}).")
    return {"links": [{key: link[key] for key in ("source_column", "target_table", "target_column")} for link in suggestions["links"]],
            "channel": calculation, "needs_you": needs_you}
