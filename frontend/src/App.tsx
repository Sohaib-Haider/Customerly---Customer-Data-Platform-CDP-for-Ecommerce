import { Fragment, Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, Bell, ChartNoAxesCombined, ChevronRight, CircleHelp, CloudUpload, Database, LayoutDashboard, Menu, PlugZap, Search, Settings2, ShieldCheck, Sparkles, Users, UsersRound, X, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { ConnectionProvider, useConnection } from './connection';
import { AuthProvider, useAuth } from './auth';
import { AuthScreens, LINK_PATHS } from './pages/Auth';
import { ProfilePage } from './pages/Profile';
import { Modal, ErrorNotice, Loading, Status } from './components/ui';
import { Dashboard, Metrics } from './pages/Dashboard';
import { Uploads, NewUpload } from './pages/Uploads';
import { SourceWorkspace, SourceWorkspaceRoute, LegacyBatchRoute } from './pages/SourceWorkspace';
import { Customers, CustomerProfile } from './pages/Customers';
import { Audiences, AudienceMembers } from './pages/Audiences';
import { useResource } from './hooks';
import { useOffline } from './offline';
import { WifiOff } from 'lucide-react';
import { date } from './format';
import type { Page } from './types';

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Tokens/data are deliberately not logged. */ }
  render() { return this.state.failed ? <main className="fatal"><h1>Something interrupted this view.</h1><p>Your saved data is still on the backend.</p><button className="button primary" onClick={() => window.location.assign('/')}>Return to dashboard</button></main> : this.props.children; }
}

/**
 * A short fade-and-rise of the page content on every page change. Enter only, so it never
 * delays navigation; Web Animations API, so pages are not remounted (no refetch, state kept);
 * off for users who ask for reduced motion.
 */
const PAGE_ENTER: Keyframe[] = [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }];
function usePageEnter(pathname: string) {
  const ref = useRef<HTMLElement>(null); const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = ref.current;
    if (!el || typeof el.animate !== 'function' || matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const animation = el.animate(PAGE_ENTER, { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
    return () => animation.cancel();
  }, [pathname]);
  return ref;
}

/** One notice for the whole app while the backend can't be reached; pages keep showing what they last loaded. */
function OfflineBanner() {
  if (!useOffline()) return null;
  return <div className="offline-banner" role="status"><WifiOff size={16} /><span><b>You're offline.</b> Showing the last loaded data; changes are paused until the connection is back.</span></div>;
}

function ConnectionModal() {
  const connection = useConnection(); const auth = useAuth(); const [value, setValue] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  if (auth.enabled && auth.status === 'ready') return <Modal title="Your workspace" onClose={connection.close}><div className="connection-intro"><div className="empty-icon"><ShieldCheck size={26} /></div><p>Signed in as <strong>{auth.email}</strong>{auth.store && <> to <strong>{auth.store.name}</strong></>}. Your access renews automatically while you stay signed in.</p></div><Link className="button full" to="/profile" onClick={connection.close}>Your profile<ArrowRight size={17} /></Link><button className="button primary full" onClick={() => void auth.signOut()}>Sign out<ArrowRight size={17} /></button></Modal>;
  return <Modal title="Connect your workspace" onClose={connection.close}><div className="connection-intro"><div className="empty-icon"><ShieldCheck size={26} /></div><p>Use an operator-issued <strong>store-user token</strong> for this development workspace. Your token stays in this tab’s memory.</p></div><form onSubmit={async event => { event.preventDefault(); setBusy(true); setError(''); try { await connection.connect(value); setValue(''); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }}><label className="field">Workspace token<input type="password" autoComplete="off" value={value} onChange={e => setValue(e.target.value)} placeholder="Paste your temporary token" required /></label><ErrorNotice error={error || (connection.expired ? 'Your session expired. Enter a fresh token to reconnect.' : '')} /><p className="small muted">{auth.enabled ? 'Developer access for operators. Store owners should sign in with their account instead.' : 'Account sign-in is not configured for this deployment.'} Never paste your database password or signing secret here. Refreshing the tab requires reconnecting.</p><button className="button primary full" disabled={busy}>{busy ? 'Checking access…' : 'Connect workspace'}<ArrowRight size={17} /></button></form>{connection.connected && <button className="text-button disconnect" onClick={connection.disconnect}>Disconnect this workspace</button>}</Modal>;
}

function Notifications({ close }: { close: () => void }) {
  const { data, error, loading } = useResource<Page>('/api/ingestion/batches/?limit=5');
  return <div className="notification-popover"><div className="section-heading"><h3>Recent uploads</h3><button className="icon-button" aria-label="Close recent uploads" onClick={close}><X size={15} /></button></div>{loading && <Loading text="Loading recent uploads…" />}{error && <p className="small">{error}</p>}{data?.results.map(batch => <Link onClick={close} key={batch.id} to={`/uploads/${batch.id}`}><span>Import {batch.id.slice(0, 8)}<small>{date(batch.created_at, true)}</small></span><Status value={batch.status} /></Link>)}{data?.count === 0 && <p className="muted small">Your uploads will appear here.</p>}</div>;
}

function Shell() {
  const connection = useConnection(); const auth = useAuth(); const location = useLocation(); const navigate = useNavigate(); const [mobile, setMobile] = useState(false); const [sidebarCollapsed, setSidebarCollapsedState] = useState(() => { try { return localStorage.getItem('customerly.sidebar') === 'collapsed'; } catch { return false; } }); const setSidebarCollapsed = (value: boolean) => { setSidebarCollapsedState(value); try { localStorage.setItem('customerly.sidebar', value ? 'collapsed' : 'open'); } catch { /* storage unavailable */ } }; const [search, setSearch] = useState(''); const [notifications, setNotifications] = useState(false); const [help, setHelp] = useState(false);
  const pageRef = usePageEnter(location.pathname);
  const sourceMatch = location.pathname.match(/^\/sources\/([^/]+)\//);
  const sourceBase = sourceMatch ? `/sources/${sourceMatch[1]}` : null;
  const section = location.pathname.includes('/mapping') ? 'Mapping' : location.pathname.includes('preprocessing') ? 'Preprocessing' : location.pathname.startsWith('/sources') || location.pathname.startsWith('/uploads') ? 'Sources' : location.pathname.startsWith('/customers') ? 'Customers' : location.pathname.startsWith('/audiences') ? 'Audiences' : location.pathname.startsWith('/metrics') ? 'Metrics' : location.pathname.startsWith('/profile') ? 'Profile' : 'Overview';
  return <div className={`app-shell${sidebarCollapsed ? ' collapsed' : ''}`}><a className="skip-link" href="#main">Skip to content</a>{mobile && <button className="sidebar-scrim" aria-label="Close navigation" onClick={() => setMobile(false)} />}<aside className={`sidebar ${mobile ? 'open' : ''}`}><div className="brand-row"><Link className="brand" to="/" onClick={() => setMobile(false)}><span className="brand-mark">c<span /></span><span className="brand-text">customerly<span className="brand-dot">.</span></span></Link><button type="button" className="sidebar-toggle" aria-label={sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'} title={sidebarCollapsed ? 'Expand' : 'Collapse'} onClick={() => setSidebarCollapsed(!sidebarCollapsed)}>{sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button></div><p className="nav-label">MENU</p><nav aria-label="Main navigation">{[{ to: '/', title: 'Dashboard', Icon: LayoutDashboard }, { to: '/metrics', title: 'Analytics', Icon: ChartNoAxesCombined }, { to: '/uploads', title: 'Sources', Icon: Database }, { to: '/customers', title: 'Customers', Icon: Users }, { to: '/audiences', title: 'Audiences', Icon: UsersRound }].map(({ to, title, Icon }) => <Fragment key={to}><NavLink className={title === 'Sources' && (sourceBase || location.pathname === '/mapping-history' || location.pathname === '/preprocessing') ? 'active' : undefined} to={to} end={to === '/'} onClick={() => setMobile(false)}><Icon size={19} /><span className="nav-text">{title}</span></NavLink>{title === 'Sources' && <div className="source-subnav"><Link className={location.pathname.endsWith('/files') || location.pathname === '/uploads/new' ? 'active' : ''} to={sourceBase ? `${sourceBase}/files${location.search}` : '/uploads/new'} onClick={() => setMobile(false)}>Uploaded files</Link><Link className={location.pathname.endsWith('/mapping') || location.pathname === '/mapping-history' ? 'active' : ''} to={sourceBase ? `${sourceBase}/mapping${location.search}` : '/mapping-history'} onClick={() => setMobile(false)}>Mapping</Link><Link className={location.pathname.includes('preprocessing') ? 'active' : ''} to={sourceBase ? `${sourceBase}/preprocessing${location.search}` : '/preprocessing'} onClick={() => setMobile(false)}>Preprocessing</Link></div>}</Fragment>)}</nav><div className="sidebar-bottom"><button className="sidebar-help" aria-label="Help & getting started" title="Help & getting started" onClick={() => setHelp(true)}><CircleHelp size={18} /><span className="nav-text">Help & getting started</span></button><button className="sidebar-profile" onClick={connection.open} title={auth.store?.name || 'Workspace'}><span className="user-avatar"><Users size={17} /><i className={`profile-dot ${connection.connected && !connection.expired ? 'online' : ''}`} /></span><span className="sidebar-profile-text"><b>{connection.connected ? (auth.store?.name || 'Connected workspace') : 'Connect workspace'}</b><small>{connection.expired ? 'Token expired' : auth.store ? auth.email : 'Development access'}</small></span><ChevronRight size={14} /></button></div></aside><div className="main-shell"><button className="icon-button mobile-menu mobile-menu-float" aria-label="Open navigation" onClick={() => setMobile(true)}><Menu size={20} /></button><main ref={pageRef} id="main" className="page-content" key={connection.connected ? 'connected' : 'offline'}><OfflineBanner /><Routes><Route path="/" element={<Dashboard />} /><Route path="/metrics" element={<Metrics />} /><Route path="/uploads" element={<Uploads />} /><Route path="/uploads/new" element={<NewUpload />} /><Route path="/uploads/:id" element={<LegacyBatchRoute />} /><Route path="/sources/:sourceId/:view" element={<SourceWorkspaceRoute />} /><Route path="/mapping-history" element={<SourceWorkspace view="mapping" />} /><Route path="/preprocessing" element={<SourceWorkspace view="preprocessing" />} /><Route path="/customers" element={<Customers />} /><Route path="/customers/:id" element={<CustomerProfile />} /><Route path="/audiences" element={<Audiences />} /><Route path="/audiences/:key" element={<AudienceMembers />} /><Route path="/profile" element={<ProfilePage />} /><Route path="*" element={<div className="panel empty"><h1>Page not found</h1><Link className="button primary" to="/">Back to dashboard</Link></div>} /></Routes><footer className="page-footer"><span>Customerly · A clearer view of your customers</span><span><ShieldCheck size={13} />Store-scoped data</span></footer></main></div>{connection.modal && <ConnectionModal />}{help && <Modal title="From data to customer intelligence" onClose={() => setHelp(false)}><ol className="help-steps"><li>Select a source and upload your CSV files.</li><li>Review the detected fields and confirm how your files connect.</li><li>Approve preprocessing. The backend validates before saving.</li><li>Explore your dashboard and customers while predictions run.</li></ol><p className="small muted">Audience membership needs an explicit policy. The current CLV model requires GBP history and an observation date. Campaigns and normal signin are planned for later.</p><Link className="button primary" to="/uploads/new" onClick={() => setHelp(false)}>Start an upload<ArrowRight size={16} /></Link></Modal>}</div>;
}

/** Sign-in screens until a store workspace is connected (account sign-in is on unless VITE_ACCOUNT_SIGNIN=false). */
function Gate() {
  const auth = useAuth(); const connection = useConnection(); const location = useLocation();
  if (!auth.enabled) return <Shell />;
  if (LINK_PATHS.includes(location.pathname)) return <AuthScreens onDeveloperToken={connection.open} />;
  if (connection.connected) return ['/login', '/signup', '/forgot-password'].includes(location.pathname) ? <Navigate to="/" replace /> : <Shell />;
  return <><AuthScreens onDeveloperToken={connection.open} />{connection.modal && <ConnectionModal />}</>;
}

export default function App() { return <ErrorBoundary><BrowserRouter><ConnectionProvider><AuthProvider><Gate /></AuthProvider></ConnectionProvider></BrowserRouter></ErrorBoundary>; }
