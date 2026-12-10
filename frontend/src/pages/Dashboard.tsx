import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Package, RefreshCw, ArrowDownToLine, ArrowRight, ArrowUpRight, ChartNoAxesCombined, CloudUpload, ShoppingBag, Sparkles, Users, Wallet } from 'lucide-react';
import { useConnection } from '../connection';
import { useResource } from '../hooks';
import { currencySymbol, date, display, label, money, number } from '../format';
import { AreaChart, Donut } from '../components/charts';
import { DataIllustration } from '../components/illustrations';
import { useMorph } from '../components/morph';
import { Badge, ConnectionRequired, Empty, ErrorNotice, Loading, PageHeader, Skeleton, Status } from '../components/ui';
import type { Audience, Card, Metric, Page, Row } from '../types';

type Series = Row[];
const pct = (value: number, total: number) => total ? Math.round((value / total) * 1000) / 10 : 0;

function firstSource(metric?: Metric | null) { return Object.keys(metric?.results || {})[0]; }
// Money KPIs are withheld for a source whose currency was never declared; say so instead of showing 0 or "no orders".
const CURRENCY_UNVERIFIED = /currency has not been verified/i;
function currencyUnverified(metric: Metric | null | undefined, source?: string) { return !!source && CURRENCY_UNVERIFIED.test(metric?.unavailable?.[source] || ''); }
function CurrencyMissing() { return <p className="muted">Set your source currency to see revenue. <Link className="dash-link" to="/uploads">Go to Sources →</Link></p>; }

function Trend({ value, suffix }: { value: number | null; suffix: string }) {
  if (value === null || !Number.isFinite(value)) return <small className="dash-trend">{suffix}</small>;
  const up = value >= 0;
  return <small className={`dash-trend ${up ? 'up' : 'down'}`}><b>{`${up ? '+' : ''}${number(value, 1)}%`}</b> {suffix}</small>;
}

function Sparkline({ values, color, label: name }: { values: number[]; color: string; label: string }) {
  const id = useId().replaceAll(':', '');
  if (values.length < 2) return null;
  const w = 120, h = 46, pad = 5; const max = Math.max(...values), min = Math.min(...values); const span = max - min || 1;
  const pts = values.map((v, i) => [pad + (i * (w - pad * 2)) / (values.length - 1), h - pad - ((v - min) / span) * (h - pad * 2)] as [number, number]);
  const line = smoothPath(pts); const last = pts[pts.length - 1];
  return <svg className="dash-spark" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${name} trend over ${values.length} months`}><defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity=".28" /><stop offset="100%" stopColor={color} stopOpacity="0" /></linearGradient></defs><path className="anim-grow-y" d={`${line} L${last[0]},${h} L${pts[0][0]},${h} Z`} fill={`url(#${id})`} /><path className="anim-draw" pathLength={1} d={line} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" /><circle className="anim-fade" cx={last[0]} cy={last[1]} r="4" fill={color} stroke="#fff" strokeWidth="1.5" /></svg>;
}

function MiniColumns({ values, color, label: name }: { values: number[]; color: string; label: string }) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 1);
  return <div className="dash-cols" role="img" aria-label={`${name} per month, ${values.length} months`}>{values.map((v, i) => <i key={i} className="anim-grow-y" title={number(v)} style={{ animationDelay: `${i * 45}ms`, height: `${Math.max(8, (v / max) * 100)}%`, background: color, opacity: i === values.length - 1 ? 1 : 0.35 + (0.5 * i) / values.length }} />)}</div>;
}

function KpiCard({ title, Icon, tone, value, trend, loading, featured, spark }: { title: string; Icon: typeof Users; tone: string; value: string; trend: React.ReactNode; loading: boolean; featured?: boolean; spark?: React.ReactNode }) {
  return <article className={`dash-kpi ${tone}${featured ? ' featured' : ''}`} aria-busy={loading || undefined}>
    <div className="dash-kpi-top"><i><Icon size={19} /></i><span>{title}</span></div>
    <div className="dash-kpi-body"><div className="dash-kpi-bottom">{loading ? <><Skeleton width={90} height={26} /><Skeleton width={120} height={12} /></> : <><strong>{value}</strong>{trend}</>}</div>{!loading && spark}</div>
  </article>;
}

function Rings({ rings, center, label: ringLabel }: { rings: { value: number; color: string }[]; center: string; label: string }) {
  const size = 200, stroke = 14;
  return <div className="dash-rings"><svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={ringLabel}>{rings.map((ring, i) => { const r = 88 - i * (stroke + 6); const length = 2 * Math.PI * r; const dash = Math.max(0, Math.min(1, ring.value)) * length; return <g key={i}><circle cx="100" cy="100" r={r} fill="none" stroke="#eef2f7" strokeWidth={stroke} /><circle cx="100" cy="100" r={r} fill="none" stroke={ring.color} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${dash} ${length - dash}`} transform="rotate(-90 100 100)" className="anim-arc" style={{ animationDelay: `${i * 120}ms` }} /></g>; })}</svg><strong>{center}</strong></div>;
}

const TIERS = [{ name: 'Platinum', tone: 'platinum' }, { name: 'Platinum', tone: 'platinum' }, { name: 'Gold', tone: 'gold' }, { name: 'Gold', tone: 'gold' }, { name: 'Silver', tone: 'silver' }, { name: 'Silver', tone: 'silver' }];

function smoothPath(points: [number, number][]) {
  if (points.length < 2) return points.length ? `M${points[0][0]},${points[0][1]}` : '';
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = points[i - 1] || points[i]; const [x1, y1] = points[i]; const [x2, y2] = points[i + 1]; const [x3, y3] = points[i + 2] || points[i + 1];
    d += ` C${x1 + (x2 - x0) / 6},${y1 + (y2 - y0) / 6} ${x2 - (x3 - x1) / 6},${y2 - (y3 - y1) / 6} ${x2},${y2}`;
  }
  return d;
}

const RANGES = [{ key: '30', name: 'Last 30 Days', days: 30, step: 2 }, { key: '90', name: 'Last 90 Days', days: 90, step: 6 }, { key: 'all', name: 'All time', days: 0, step: 14 }];

function RevenuePanel({ source, currency, total, loadingTotal, currencyMissing = false }: { source?: string; currency?: string | null; total: number | null; loadingTotal: boolean; currencyMissing?: boolean }) {
  const daily = useResource<Metric>('/api/kpis/total_revenue/?by=day');
  const [range, setRange] = useState('30');
  const all = ((source && daily.data?.results[source]) || []) as Row[];
  const spec = RANGES.find(item => item.key === range)!;
  const pickRows = (rows: Row[]) => { const out: Row[] = []; for (let i = 0; i < rows.length; i += spec.step) { const chunk = rows.slice(i, i + spec.step); out.push({ day: chunk[0].day, end: chunk[chunk.length - 1].day, revenue: chunk.reduce((sum, row) => sum + Number(row.revenue || 0), 0) }); } return out; };
  const current = spec.days ? all.slice(-spec.days) : all; const previous = spec.days ? all.slice(-spec.days * 2, -spec.days) : [];
  const sum = (rows: Row[]) => rows.reduce((acc, row) => acc + Number(row.revenue || 0), 0);
  const rangeTotal = spec.days ? sum(current) : total ?? sum(all);
  const change = previous.length ? ((sum(current) - sum(previous)) / Math.abs(sum(previous) || 1)) * 100 : null;
  const perDay = current.length ? sum(current) / current.length : 0;
  if (currencyMissing) return <section className="panel dash-revenue" aria-label="Revenue overview">
    <div className="dash-head"><h2>Revenue overview</h2></div><CurrencyMissing />
  </section>;
  return <section className="panel dash-revenue" aria-label="Revenue overview">
    <div className="dash-head"><h2>Revenue overview</h2><select className="rev-range" aria-label="Revenue period" value={range} onChange={event => setRange(event.target.value)}>{RANGES.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}</select></div>
    <div className="rev-summary"><div><span className="dash-sub">Total revenue</span>{(loadingTotal && !spec.days) || (daily.loading && !daily.data) ? <Skeleton width={180} height={32} /> : <div className="dash-big">{money(rangeTotal, currency)}{change !== null && <span className={`dash-pill ${change >= 0 ? 'up' : 'down'}`}>{change >= 0 ? '▲' : '▼'} {`${number(Math.abs(change), 2)}%`}</span>}<span className="dash-pill up" title="Average revenue per day in this period">{`${money(perDay, currency)}/day`}</span></div>}</div>
      </div>
    <ErrorNotice error={daily.error} retry={daily.refresh} />
    {daily.loading && !daily.data ? <Loading text="Loading revenue over time…" /> : <RevenueChart rows={pickRows(current)} currency={currency} />}
  </section>;
}

function RevenueChart({ rows, currency }: { rows: Row[]; currency?: string | null }) {
  const box = useRef<HTMLDivElement>(null); const [width, setWidth] = useState(720); const [active, setActive] = useState<number | null>(null);
  useEffect(() => { const el = box.current; if (!el) return; const ro = new ResizeObserver(([entry]) => setWidth(Math.max(320, entry.contentRect.width))); ro.observe(el); return () => ro.disconnect(); }, []);
  const values = rows.map(row => Number(row.revenue) || 0);
  const height = 250, left = 56, right = 8, top = 14, bottom = 214, track = bottom + 16;
  const max = Math.max(...values, 0) * 1.12 || 1; const min = Math.min(0, ...values);
  const x = (i: number) => left + (rows.length === 1 ? (width - left - right) / 2 : (i * (width - left - right)) / (rows.length - 1));
  const y = (v: number) => bottom - ((v - min) / (max - min)) * (bottom - top);
  const points = useMorph(values.map((v, i) => [x(i), y(v)] as [number, number]));
  if (!rows.length) return <p className="muted">Revenue appears once orders are imported.</p>;
  const line = smoothPath(points);
  const ticks = [0, 0.2, 0.4, 0.6, 0.8, 1].map(t => min + t * (max - min));
  const short = (v: number) => Math.abs(v) >= 1e6 ? `${number(v / 1e6, 1)}M` : Math.abs(v) >= 1e3 ? `${number(v / 1e3, 0)}k` : number(v, 0);
  const segments = 4; const segWidth = (width - left - right) / segments;
  const peak = values.indexOf(Math.max(...values));
  const focus = active ?? peak; const seg = Math.min(segments - 1, Math.floor((x(focus) - left) / segWidth));
  const bandStart = left + seg * segWidth + 10, bandEnd = left + (seg + 1) * segWidth - 10;
  const inBand = points.filter(([px]) => px >= bandStart && px <= bandEnd);
  const band = inBand.length > 1 ? `${smoothPath(inBand)} L${inBand[inBand.length - 1][0]},${bottom} L${inBand[0][0]},${bottom} Z` : '';
  const pick = (clientX: number) => { const rect = box.current!.getBoundingClientRect(); const px = clientX - rect.left; let best = 0; points.forEach(([px2], i) => { if (Math.abs(px2 - px) < Math.abs(points[best][0] - px)) best = i; }); setActive(best); };
  const dayText = (row: Row) => String(row.day).slice(0, 10);
  const short2 = (row: Row) => { const d = new Date(`${dayText(row)}T12:00:00`); return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const labelIdx = Array.from({ length: segments + 1 }, (_, i) => Math.round((i * (rows.length - 1)) / segments));
  const clipId = 'rev-clip';
  return <div className="rev-chart" ref={box}>
    <svg width={width} height={height + 40} role="img" aria-label={`Revenue, ${rows.length} points`} tabIndex={0}
      onMouseMove={event => pick(event.clientX)} onMouseLeave={() => setActive(null)} onClick={event => pick(event.clientX)} onBlur={() => setActive(null)}
      onKeyDown={event => { if (event.key === 'ArrowRight') setActive(i => Math.min(rows.length - 1, (i ?? -1) + 1)); if (event.key === 'ArrowLeft') setActive(i => Math.max(0, (i ?? rows.length) - 1)); if (event.key === 'Escape') setActive(null); }}>
      <defs><pattern id="rev-hatch" width="4" height="4" patternUnits="userSpaceOnUse"><line x1="2" y1="0" x2="2" y2="4" stroke="#5ec8f2" strokeWidth="1" strokeDasharray="1 1.6" /></pattern><clipPath id={clipId}><rect x={left} y={0} width={width - left - right} height={bottom + 2} /></clipPath></defs>
      {ticks.map(t => <g key={t}><line x1={left} x2={width - right} y1={y(t)} y2={y(t)} stroke="#f1f3f6" /><text x={left - 22} y={y(t) + 4} textAnchor="end" className="rev-axis">{short(t)}</text><line x1={left - 14} x2={left - 9} y1={y(t)} y2={y(t)} stroke="#111827" strokeWidth="1.5" /></g>)}
      {band && <path className="anim-fade" d={band} fill="url(#rev-hatch)" clipPath={`url(#${clipId})`} />}
      <path className="anim-draw" pathLength={1} d={line} fill="none" stroke="#1e88e5" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" clipPath={`url(#${clipId})`} />
      <rect x={left - 20} y={track} width={width - left - right + 20} height="8" rx="4" fill="#e9ebef" />
      <rect x={bandStart} y={track - 4} width={bandEnd - bandStart} height="3" rx="1.5" fill="#1e9bf0" />
      {labelIdx.map((idx, i) => { const cell = (width - left - right + 20) / (segments + 1); const cx = left - 20 + cell * i + cell / 2; return <g key={i}>{i > 0 && <line x1={left - 20 + cell * i} x2={left - 20 + cell * i} y1={track + 10} y2={height + 38} stroke="#e5e7eb" />}<text x={i === 0 ? left - 20 : i === segments ? width - right : cx} y={height + 30} textAnchor={i === 0 ? 'start' : i === segments ? 'end' : 'middle'} className="rev-axis x">{short2(rows[idx])}</text></g>; })}
      {active !== null && <circle cx={points[active][0]} cy={points[active][1]} r="5" fill="#1e88e5" stroke="#fff" strokeWidth="2" />}
    </svg>
    {active !== null && <div className="rev-tip" role="status" style={{ left: Math.min(Math.max(points[active][0] + 70, 80), width - 70), top: Math.max(0, points[active][1] - 70) }}><small>{dayText(rows[active])}{rows[active].end && String(rows[active].end).slice(0, 10) !== dayText(rows[active]) ? ` → ${String(rows[active].end).slice(0, 10)}` : ''}</small><span>Revenue:</span><b>{money(values[active], currency)}</b></div>}
  </div>;
}

const CAT_COLORS = ['#1e9bf0', '#f59e0b', '#5cb85c', '#b51fe0', '#cbd5e1', '#94a3b8'];
function shortMoney(value: number, currency?: string | null) { const symbol = currencySymbol(currency); const abs = Math.abs(value); return abs >= 1e6 ? `${symbol}${number(value / 1e6, 2)}M` : abs >= 1e3 ? `${symbol}${number(value / 1e3, 1)}K` : money(value, currency); }

export function Dashboard() {
  const customers = useResource<Metric>('/api/kpis/total_customers/');
  const revenue = useResource<Metric>('/api/kpis/total_revenue/');
  const aov = useResource<Metric>('/api/kpis/average_order_value/');
  const monthly = useResource<Metric>('/api/kpis/revenue_by_month/');
  const orders = useResource<Metric>('/api/kpis/total_orders/');
  const ordersByMonth = useResource<Metric>('/api/kpis/total_orders/?by=month');
  const items = useResource<Metric>('/api/kpis/avg_items_per_order/');
  const itemsByMonth = useResource<Metric>('/api/kpis/avg_items_per_order_by_month/');
  const products = useResource<Metric>('/api/kpis/total_products/');
  const newCustomers = useResource<Metric>('/api/kpis/new_customers_by_month/');
  const repeat = useResource<Metric>('/api/kpis/repeat_purchase_rate/');
  const top = useResource<Metric>('/api/kpis/top_customers_by_revenue/');
  const byCategory = useResource<Metric>('/api/kpis/total_revenue/?by=category');
  const topProducts = useResource<Metric>('/api/kpis/top_products_by_revenue/');
  const audiences = useResource<{ audiences: Audience[] }>('/api/audiences/');

  const source = firstSource(revenue.data) || firstSource(orders.data) || firstSource(customers.data);
  const currencyMissing = currencyUnverified(revenue.data, source);
  const ordersRow = (source && orders.data?.results[source]) as Row | undefined;
  const currency = source ? revenue.data?.sources[source]?.currency : null;
  const totalCustomers = Object.values(customers.data?.results || {}).reduce((sum, row) => sum + Number((row as Row).customers || 0), 0);
  const revenueRow = (source && revenue.data?.results[source]) as Row | undefined;
  const aovRow = (source && aov.data?.results[source]) as Row | undefined;
  const series = ((source && monthly.data?.results[source]) || []) as Series;
  const last = series.length ? Number(series[series.length - 1].revenue) : null; const prev = series.length > 1 ? Number(series[series.length - 2].revenue) : null;
  const revenueTrend = last !== null && prev ? ((last - prev) / Math.abs(prev)) * 100 : null;
  const newSeries = ((source && newCustomers.data?.results[source]) || []) as Series;
  const newLast = newSeries.length ? Number(newSeries[newSeries.length - 1].new_customers) : 0;
  const itemsRow = (source && items.data?.results[source]) as Row | undefined;
  const productsRow = (source && products.data?.results[source]) as Row | undefined;
  const unitsSpark = (((source && itemsByMonth.data?.results[source]) || []) as Row[]).map(row => Math.round((Number(row.avg_units) || 0) * (Number(row.purchase_orders) || 0)));
  const unitsLast = unitsSpark.length ? unitsSpark[unitsSpark.length - 1] : null;
  const itemsSpark = (((source && itemsByMonth.data?.results[source]) || []) as Row[]).map(row => Number(row.avg_units) || 0);
  const orderRows = ((source && ordersByMonth.data?.results[source]) || []) as Row[];
  const orderSpark = orderRows.map(row => Number(row.purchase_orders) || 0);
  const aovSpark = orderRows.map(row => { const month = series.find(item => String(item.month).slice(0, 7) === String(row.month).slice(0, 7)); const count = Number(row.purchase_orders) || 0; return month && count ? Number(month.revenue) / count : 0; }).filter(value => value > 0);
  const catAll = (((source && byCategory.data?.results[source]) || []) as Row[]).map(row => ({ name: String(row.category), value: Number(row.revenue) || 0 })).filter(row => row.value > 0).sort((x, y) => y.value - x.value);
  const catRows = catAll.length > 5 ? [...catAll.slice(0, 4), { name: 'Other', value: catAll.slice(4).reduce((acc, row) => acc + row.value, 0) }] : catAll;
  const catTotal = catAll.reduce((acc, row) => acc + row.value, 0);
  const productRows = (((source && topProducts.data?.results[source]) || []) as Row[]).slice(0, 5);
  const repeatRow = (source && repeat.data?.results[source]) as Row | undefined;
  const buyers = Number(repeatRow?.customers || 0); const repeatRate = Number(repeatRow?.repeat_rate || 0);
  const returning = Math.round((repeatRate / 100) * buyers);
  const topRows = (((source && top.data?.results[source]) || []) as Row[]).slice(0, 6);
  const churn = audiences.data?.audiences.find(item => item.key === 'churn'); const clv = audiences.data?.audiences.find(item => item.key === 'clv');
  const segTotal = churn?.total_customers || clv?.total_customers || totalCustomers;
  const busy = (resource: { loading: boolean; data: unknown }) => resource.loading && !resource.data;

  return <><PageHeader title="Dashboard"><Link className="button primary upload-csv-button" to="/uploads/new"><CloudUpload size={17} />Upload data</Link></PageHeader><ConnectionRequired>
    <ErrorNotice error={customers.error || revenue.error || aov.error || monthly.error} retry={() => { customers.refresh(); revenue.refresh(); aov.refresh(); monthly.refresh(); }} />
    <div className="dash-grid">
      <div className="dash-kpis">
        <KpiCard featured tone="blue" title="Total customers" Icon={Users} loading={busy(customers)} value={number(totalCustomers)} trend={<small className="dash-trend"><b className="dash-new">{`▲ +${number(newLast)}`}</b> new last month</small>} />
        <KpiCard tone="orange" title="Purchase orders" Icon={ShoppingBag} loading={busy(orders)} value={ordersRow ? number(ordersRow.purchase_orders) : '—'} trend={<small className="dash-trend">{ordersRow ? <><b className="down-text">{number(ordersRow.return_orders)}</b> returns</> : 'No orders yet'}</small>} spark={<Sparkline values={orderSpark} color="#f59e0b" label="Purchase orders" />} />

        <KpiCard tone="green" title="Avg order value" Icon={ChartNoAxesCombined} loading={busy(aov)} value={aovRow ? money(aovRow.average_order_value, currency) : '—'} trend={<small className="dash-trend">{currencyMissing ? 'Set source currency' : 'per order'}</small>} spark={<Sparkline values={aovSpark} color="#22c55e" label="Avg order value" />} />
        <KpiCard tone="purple" title="Total products" Icon={Package} loading={busy(products)} value={productsRow ? number(productsRow.products) : '—'} trend={<small className="dash-trend">{unitsLast !== null ? <><b>{number(unitsLast)}</b> sold last month</> : 'No sales yet'}</small>} spark={<MiniColumns values={unitsSpark} color="#b51fe0" label="Units sold" />} />
      </div>

      <RevenuePanel source={source} currency={currency} total={revenueRow ? Number(revenueRow.revenue) : null} loadingTotal={busy(revenue)} currencyMissing={currencyMissing} />

      <section className="panel dash-top" aria-label="Top customers">
        <div className="dash-head"><h2>Top customers</h2><Link className="dash-link" to="/customers">View all</Link></div>
        {busy(top) ? <Loading text="Loading top customers…" /> : currencyMissing ? <CurrencyMissing /> : topRows.length ? <ul className="dash-top-list">{topRows.map((row, i) => { const name = row.email ? String(row.email).split('@')[0] : String(row.customer); const tier = TIERS[i]; return <li key={String(row.id)}><Link to={`/customers/${row.id}`}><span className="dash-avatar">{name.slice(0, 2).toUpperCase()}</span><div><b>{name}</b><small>{money(row.revenue, currency)} · {number(row.purchase_orders)} orders</small></div><span className={`dash-tier ${tier.tone}`}>{tier.name}</span></Link></li>; })}</ul> : <p className="muted">Top customers appear once orders are imported.</p>}
      </section>

      <div className="dash-pair">
        <section className="panel dash-category" aria-label="Revenue by category">
          <div className="dash-head"><h2>Revenue by category</h2></div>
          {busy(byCategory) ? <Loading text="Loading revenue by category…" /> : currencyMissing ? <CurrencyMissing /> : catRows.length ? <div className="dash-cat">
            <div className="dash-donut"><svg viewBox="0 0 120 120" role="img" aria-label={`Revenue split across ${catRows.length} categories`}>{(() => { let start = 0; const r = 46, len = 2 * Math.PI * r; return catRows.map((row, k) => { const part = catTotal ? row.value / catTotal : 0; const dash = Math.max(0, part * len - 2); const el = <circle key={row.name} cx="60" cy="60" r={r} fill="none" stroke={CAT_COLORS[k % CAT_COLORS.length]} strokeWidth="16" strokeDasharray={`${dash} ${len - dash}`} strokeDashoffset={-start} transform="rotate(-90 60 60)" className="anim-arc" style={{ animationDelay: `${k * 90}ms` }} />; start += part * len; return el; }); })()}</svg><div><strong>{shortMoney(catTotal, currency)}</strong><small>Revenue</small></div></div>
            <ul className="dash-legend">{catRows.map((row, k) => <li key={row.name}><i style={{ background: CAT_COLORS[k % CAT_COLORS.length] }} /><span title={row.name}><em className="dash-dot" style={{ background: CAT_COLORS[k % CAT_COLORS.length] }} />{row.name}</span><b>{`${number(catTotal ? (row.value / catTotal) * 100 : 0, 0)}%`}</b></li>)}</ul>
          </div> : <p className="muted">Category revenue appears once products have categories.</p>}
        </section>
        <section className="panel dash-products" aria-label="Top products">
          <div className="dash-head"><h2>Top products</h2><Link className="dash-link" to="/metrics">All metrics</Link></div>
          {busy(topProducts) ? <Loading text="Loading top products…" /> : currencyMissing ? <CurrencyMissing /> : productRows.length ? <table className="dash-prod-table"><thead><tr><th>Product name</th><th>Units</th><th>Revenue</th></tr></thead><tbody>{productRows.map(row => <tr key={String(row.product_id)}><td><span className="dash-prod-rank">{String(row.rank)}</span><span className="dash-prod-name" title={String(row.product)}>{String(row.product)}</span></td><td>{number(row.units)}</td><td className="dash-prod-rev">{money(row.revenue, currency)}</td></tr>)}</tbody></table> : <p className="muted">Top products appear once orders are imported.</p>}
        </section>
      </div>

      <section className="panel dash-segments" aria-label="Segments">
        <div className="dash-head"><h2>Segments</h2><Link className="dash-link" to="/audiences">Audiences</Link></div>
        {busy(audiences) ? <Loading text="Loading segments…" /> : churn?.member_count == null && clv?.member_count == null ? <p className="muted">Prepare audiences to see segments.</p> : <div className="dash-split">
          <Rings label="Segment share of customers" center={number(segTotal)} rings={[{ value: segTotal ? (churn?.member_count || 0) / segTotal : 0, color: '#22c55e' }, { value: segTotal ? (clv?.member_count || 0) / segTotal : 0, color: '#b51fe0' }]} />
          <ul className="dash-stats-list">
            <li><span>At risk of churning</span><b className="c-green">{number(churn?.member_count || 0)}</b><small>{`${pct(churn?.member_count || 0, segTotal)}%`} of customers</small></li>
            <li><span>Likely high-value</span><b className="c-purple">{number(clv?.member_count || 0)}</b><small>{`${pct(clv?.member_count || 0, segTotal)}%`} of customers</small></li>
          </ul>
        </div>}
      </section>
    </div>
  </ConnectionRequired></>;
}

function MetricCard({ card }: { card: Card }) {
  const [dimension, setDimension] = useState('');
  const metric = useResource<Metric>(`/api/kpis/${card.key}/${dimension ? `?by=${dimension}` : ''}`);
  return <section className="panel metric-panel"><div className="section-heading"><div><Badge tone="blue">{card.category}</Badge><h3>{card.name}</h3></div>{card.dimensions.length > 0 && <select aria-label={`${card.name} breakdown`} value={dimension} onChange={event => setDimension(event.target.value)}><option value="">Total</option>{card.dimensions.map(value => <option key={value} value={value}>{label(value)}</option>)}</select>}</div>{metric.loading && <Loading text={`Loading ${card.name}…`} /> }<ErrorNotice error={metric.error} retry={metric.refresh} />{metric.data && <>{Object.entries(metric.data.results).map(([code, value]) => <div className="metric-source" key={code}><h4>{metric.data!.sources[code]?.name || code} <span>{metric.data!.sources[code]?.currency || ''}</span></h4>{Array.isArray(value) ? <div className="table-scroll"><table><thead><tr>{Object.keys(value[0] || {}).map(key => <th key={key}>{label(key)}</th>)}</tr></thead><tbody>{value.map((row, i) => <tr key={i}>{Object.values(row).map((cell, j) => <td key={j}>{display(cell)}</td>)}</tr>)}</tbody></table></div> : <div className="metric-numbers">{Object.entries(value).map(([key, cell]) => <div key={key}><span>{label(key)}</span><strong>{typeof cell === 'number' ? number(cell, Number.isInteger(cell) ? 0 : 2) : display(cell)}{metric.data!.unit === 'percent' && typeof cell === 'number' && /(rate|share|percent|ctr)$/.test(key) ? '%' : ''}</strong></div>)}</div>}</div>)}{Object.keys(metric.data.results).length === 0 && <p className="muted">No supported records for this metric yet.</p>}<details className="availability"><summary>Availability by source</summary>{Object.entries(metric.data.unavailable).map(([source, reason]) => <p key={source}><b>{metric.data!.sources[source]?.name || source}:</b> {reason}</p>)}</details>{metric.data.note && <p className="small muted">{metric.data.note}</p>}</>}</section>;
}

function cellText(value: unknown, key: string, unit: string, currency?: string | null) {
  if (typeof value !== 'number') return display(value);
  if (unit === 'currency' && !/(orders|customers|units|count|rank|lines)$/.test(key)) return money(value, currency);
  if (/(rate|share|percent|ctr)$/.test(key)) return `${number(value, 1)}%`;
  return number(value, Number.isInteger(value) ? 0 : 2);
}

const TILE_COLORS = ['#8b5cf6', '#3b82f6', '#22c55e', '#f97316', '#ec4899', '#14b8a6', '#eab308', '#6366f1'];
const MONTHLY: Record<string, { url: string; field: string; extra?: string; cumulative?: boolean; ratio?: boolean }> = {
  total_revenue: { url: '/api/kpis/total_revenue/?by=month', field: 'revenue' },
  total_orders: { url: '/api/kpis/total_orders/?by=month', field: 'purchase_orders' },
  average_order_value: { url: '/api/kpis/total_revenue/?by=month', field: 'revenue', extra: '/api/kpis/total_orders/?by=month', ratio: true },
  total_customers: { url: '/api/kpis/new_customers_by_month/', field: 'new_customers', cumulative: true },
  avg_items_per_order: { url: '/api/kpis/avg_items_per_order_by_month/', field: 'avg_units' },
};

const TILE_GRADIENTS: Record<string, [string, string]> = { total_revenue: ['#ec4899', '#6d28d9'], total_customers: ['#8b5cf6', '#3b82f6'] };

function TileChart({ values, color, gradient, upto }: { values: number[]; color: string; gradient?: [string, string]; upto?: number }) {
  const id = useId().replaceAll(':', '');
  const w = 300, h = 70, pad = 6; const max = Math.max(...values), min = Math.min(...values); const span = max - min || 1;
  const size = upto === undefined ? values.length : Math.min(values.length, 6);
  const from = upto === undefined ? 0 : Math.max(0, Math.min(upto - size + 1, values.length - size));
  const shown = values.slice(from, from + size);
  const pts = useMorph(values.length < 2 ? [] : shown.map((v, i) => [pad + (i * (w - pad * 2)) / (shown.length - 1), h - 6 - ((v - min) / span) * (h - 18)] as [number, number]));
  if (values.length < 2) return null;
  const line = smoothPath(pts); const end = gradient ? gradient[1] : color;
  const dot = upto === undefined ? null : pts[upto - from];
  return <div className="kpi-tile-chartbox"><svg className="kpi-tile-chart" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={end} stopOpacity=".26" /><stop offset="100%" stopColor={end} stopOpacity="0" /></linearGradient>{gradient && <linearGradient id={`${id}s`} x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stopColor={gradient[0]} /><stop offset="100%" stopColor={gradient[1]} /></linearGradient>}</defs><path className="anim-grow-y" d={`${line} L${pts[pts.length - 1][0]},${h} L${pts[0][0]},${h} Z`} fill={`url(#${id})`} /><path className="anim-draw" pathLength={1} d={line} fill="none" stroke={gradient ? `url(#${id}s)` : color} strokeWidth={gradient ? 2.4 : 1.8} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" /></svg>{dot && <i className="kpi-tile-dot" style={{ left: `${(dot[0] / w) * 100}%`, top: `${(dot[1] / h) * 100}%`, borderColor: end }} />}</div>;
}

function TileBars({ entries, color, unit, currency }: { entries: [string, unknown][]; color: string; unit: string; currency?: string | null }) {
  const all = entries.filter(([, v]) => typeof v === 'number') as [string, number][];
  const core = all.filter(([key]) => !/(customers|purchase_orders|orders|offered|count)$/.test(key));
  const nums = core.length >= 2 ? core : all;
  if (nums.length < 2) return null;
  const top = Math.max(...nums.map(([, v]) => Math.abs(v)), 1);
  return <div className="kpi-tile-bars" aria-hidden="true">{nums.slice(0, 5).map(([key, v]) => <div key={key} className="kpi-tile-barcol"><div className="kpi-tile-bartrack"><i className="anim-grow-y" style={{ height: `${Math.max(6, (Math.abs(v) / top) * 100)}%`, background: color }} /></div><small title={`${label(key)}: ${cellText(v, key, unit, currency)}`}>{label(key)}</small></div>)}</div>;
}

function TileProgress({ value, color }: { value: number; color: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return <div className="kpi-tile-progress" aria-hidden="true"><div><i className="anim-grow-x" style={{ width: `${pct}%`, background: color }} /></div><span><small>0%</small><small>100%</small></span></div>;
}

function KpiTile({ card, color, onEmpty }: { card: Card; color: string; onEmpty?: (key: string) => void }) {
  const metric = useResource<Metric>(`/api/kpis/${card.key}/`, 0, { shared: true });
  const spec = MONTHLY[card.key];
  const monthly = useResource<Metric>(spec?.url ?? null, 0, { shared: true });
  const extra = useResource<Metric>(spec?.extra ?? null, 0, { shared: true });
  const source = firstSource(metric.data);
  const currency = source ? metric.data?.sources[source]?.currency : null;
  const value = source ? metric.data?.results[source] : undefined;
  const wide = card.kind === 'table';
  let series: number[] = [];
  if (card.kind === 'series' && Array.isArray(value)) { const key = Object.keys(value[0] || {}).find(k => typeof value[0][k] === 'number'); series = key ? value.map(row => Number(row[key]) || 0) : []; }
  else if (spec && source) {
    const rows = (monthly.data?.results[source] || []) as Row[];
    if (spec.ratio) { const other = (extra.data?.results[source] || []) as Row[]; series = rows.map(row => { const match = other.find(item => String(item.month).slice(0, 7) === String(row.month).slice(0, 7)); const count = Number(match?.purchase_orders) || 0; return count ? Number(row.revenue) / count : 0; }).filter(v => v > 0); }
    else { let run = 0; series = rows.map(row => { const v = Number(row[spec.field]) || 0; run += v; return spec.cumulative ? run : v; }); }
  }
  const change = series.length > 1 && series[series.length - 2] ? ((series[series.length - 1] - series[series.length - 2]) / Math.abs(series[series.length - 2])) * 100 : null;
  const [pick, setPick] = useState<number | null>(null);
  const empty = !metric.loading && (!!metric.error || (!!metric.data && (!value || (Array.isArray(value) && !value.length))));
  useEffect(() => { if (empty) onEmpty?.(card.key); }, [empty, card.key, onEmpty]);
  if (empty) return null;
  let body: React.ReactNode;
  let chartUpto: number | undefined;
  if (metric.loading && !metric.data) body = <><Skeleton width={120} height={34} /><Skeleton width="60%" height={12} /></>;
  else if (metric.error) body = <p className="kpi-tile-note">Could not load this metric.</p>;
  else if (!value || (Array.isArray(value) && !value.length)) body = <p className="kpi-tile-note">No data yet</p>;
  else if (Array.isArray(value) && card.kind === 'table') {
    const rows = value.slice(0, 5); const keys = Object.keys(rows[0] || {});
    const labelKey = ['email', 'product', 'name', 'customer', 'category'].find(key => keys.includes(key)) || keys.find(key => typeof rows[0][key] !== 'number') || keys[0];
    const nameOf = (row: Row) => labelKey === 'email' ? (row.email ? String(row.email).split('@')[0] : display(row.customer)) : display(row[labelKey]);
    const valueKey = ['revenue', 'value', 'total'].find(key => keys.includes(key)) || [...keys].reverse().find(key => typeof rows[0][key] === 'number' && key !== 'rank') || keys[keys.length - 1];
    const top = Math.max(...rows.map(row => Math.abs(Number(row[valueKey]) || 0)), 1);
    body = <ul className="kpi-tile-rows">{rows.map((row, i) => <li key={i}><span title={nameOf(row)}>{nameOf(row)}</span><b>{cellText(row[valueKey], valueKey, metric.data!.unit, currency)}</b><i className="anim-grow-x" style={{ width: `${(Math.abs(Number(row[valueKey]) || 0) / top) * 100}%`, background: color }} /></li>)}{value.length > 5 && <li className="kpi-tile-more">+{value.length - 5} more</li>}</ul>;
  } else if (Array.isArray(value)) {
    const keys = Object.keys(value[0] || {}); const key = keys.find(k => typeof value[0][k] === 'number') || keys[1];
    const monthly = 'month' in (value[0] || {});
    const idx = pick !== null && pick < value.length ? pick : value.length - 1;
    if (monthly) chartUpto = idx;
    const row = value[idx];
    const prev = idx > 0 ? Number(value[idx - 1][key]) : NaN;
    const delta = monthly ? (prev ? ((Number(row[key]) - prev) / Math.abs(prev)) * 100 : null) : change;
    const shown = cellText(row[key], key, metric.data!.unit, currency);
    const monthName = (m: unknown) => { const d = new Date(`${String(m).slice(0, 7)}-01T00:00:00`); return Number.isNaN(d.getTime()) ? display(m) : d.toLocaleString(undefined, { month: 'short', year: 'numeric' }); };
    body = <><strong className={`kpi-tile-value${shown.length > 9 ? ' long' : ''}`}>{shown}</strong><div className="kpi-tile-trend">{delta !== null && <span className={delta >= 0 ? 'up' : 'down'}>{delta >= 0 ? '↗' : '↘'} {delta >= 0 ? '+' : ''}{number(delta, 1)}%</span>}{monthly ? <><span className="muted">vs previous month</span><select className="kpi-tile-month" aria-label={`${card.name} month`} value={idx} onChange={event => setPick(Number(event.target.value))}>{value.map((item, i) => <option key={i} value={i}>{monthName(item.month)}</option>)}</select></> : <span className="muted">· latest ({date(row.month)})</span>}</div></>;
  } else {
    const entries = Object.entries(value as Row).filter(([, cell]) => cell !== null && cell !== undefined);
    const [mainKey, main] = entries[0] || ['', null];
    const shown = cellText(main, mainKey, metric.data!.unit, currency);
    body = <><strong className={`kpi-tile-value${shown.length > 9 ? ' long' : ''}`}>{shown}</strong><div className="kpi-tile-trend">{change !== null ? <><span className={change >= 0 ? 'up' : 'down'}>{change >= 0 ? '↗' : '↘'} {change >= 0 ? '+' : ''}{number(change, 1)}%</span><span className="muted">· vs last month</span></> : entries.slice(1, 3).map(([key, cell]) => <span key={key} className="muted">{label(key)} <b>{cellText(cell, key, metric.data!.unit, currency)}</b></span>)}</div></>;
  }
  let alt: React.ReactNode = null;
  let roomy = false;
  if (series.length < 2 && value && !Array.isArray(value)) {
    const entries = Object.entries(value as Row).filter(([, cell]) => cell !== null && cell !== undefined);
    const [mainKey, main] = entries[0] || ['', null];
    if (typeof main === 'number' && /(rate|share|percent|ctr)$/.test(mainKey)) alt = <TileProgress value={main} color={color} />;
    else { alt = <TileBars entries={entries} color={color} unit={metric.data!.unit} currency={currency} />; roomy = entries.filter(([, v]) => typeof v === 'number').length >= 4; }
  }
  return <article className={`kpi-tile${wide ? ' wide' : roomy ? ' roomy' : ''}`} aria-busy={(metric.loading && !metric.data) || undefined} title={metric.data?.note || undefined}>
    <div className="kpi-tile-head"><span className="kpi-tile-name">{card.name}</span><i className="kpi-tile-icon" style={{ color }}><ChartNoAxesCombined size={15} /></i></div>
    {card.description && <p className="kpi-tile-desc">{card.description}</p>}
    {body}
    {series.length > 1 ? <TileChart values={series} color={color} gradient={TILE_GRADIENTS[card.key]} upto={chartUpto !== undefined && series.length === (value as unknown[]).length ? chartUpto : undefined} /> : alt}
  </article>;
}

export function Metrics() {
  const catalog = useResource<{ cards: Card[] }>('/api/kpis/');
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const hide = useCallback((key: string) => setHidden(prev => prev.has(key) ? prev : new Set(prev).add(key)), []);
  const categories = [...new Set(catalog.data?.cards.map(card => card.category))];
  return <><PageHeader title="Analytics" /><ConnectionRequired><ErrorNotice error={catalog.error} retry={catalog.refresh} />{catalog.loading && !catalog.data && <Loading text="Loading metrics…" />}
    {categories.map(category => { const cards = catalog.data!.cards.filter(card => card.category === category && !hidden.has(card.key)); if (!cards.length) return null; return <section className="kpi-row" key={category} aria-label={`${category} metrics`}><div className="kpi-row-head"><h2>{category === 'Event/Behavior' ? 'Behavior' : category === 'Marketing/Channel' ? 'Marketing' : category}</h2><small>{cards.length} metric{cards.length === 1 ? '' : 's'}</small></div><div className="kpi-row-grid">{cards.map((card, i) => <KpiTile key={card.key} card={card} onEmpty={hide} color={TILE_COLORS[(catalog.data!.cards.indexOf(card) + i) % TILE_COLORS.length]} />)}</div></section>; })}
  </ConnectionRequired></>;
}
