import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ClerkProvider, useAuth, useClerk, useUser } from '@clerk/react';
import { publishableKeyFromHost } from '@clerk/react/internal';
import { shadcn } from '@clerk/themes';
import NotFound from '@/pages/not-found';
import { Link, Redirect, Route, Switch, useLocation, useSearch, Router as WouterRouter } from 'wouter';
import {
  AlertTriangle, ArrowUpRight, BedDouble, BookOpenCheck, Building2, CalendarDays, ClipboardList, FileSearch, ListChecks, FileText, UserPlus, House, Landmark, LayoutDashboard, LogOut, Menu, MessagesSquare, PlugZap, PoundSterling, ScrollText, Search, ShieldCheck, Tags, TrendingUp, Users, Wallet, Wrench, X,
} from 'lucide-react';
import {
  getGetCohoStatusQueryKey,
  getGetMoneyOverviewQueryKey,
  getListCohoCalendarQueryKey,
  getListCohoPropertiesQueryKey,
  type CohoProperty,
  useGetCohoStatus,
  useGetCompliance,
  useGetFinanceBankFeed,
  useGetMoneyOverview,
  useListCohoCalendar,
  useListCohoProperties,
} from '@workspace/api-client-react';
import CohoMaintenancePage from '@/pages/coho-maintenance';
import CalendarPage, { typeLabel as calendarTypeLabel } from '@/pages/calendar';
import ActionsPage from '@/pages/actions';
import PropertiesPage from '@/pages/properties/PropertiesPage';
import PropertyDetailPage from '@/pages/properties/PropertyDetailPage';
import OccupancyPage, { OccupancyCard } from '@/pages/occupancy/OccupancyPage';
import PerformancePage, { PerformanceStrip } from '@/pages/performance/PerformancePage';
import StaysPage, { StaysStrip } from '@/pages/stays/StaysPage';
import ChecklistPage, { ChecklistStrip } from '@/pages/checklist/ChecklistPage';
import MessagesPage, { MessagesStrip } from '@/pages/messages/MessagesPage';
import LeadsPage, { LeadsStrip } from '@/pages/leads/LeadsPage';
import CompliancePage, { complianceQuery } from '@/pages/compliance/CompliancePage';
import RentPage from '@/pages/finance/RentPage';
import { bankFeedQueryOptions } from '@/pages/finance/BankFeedPage';
import { MoneyTrend } from '@/pages/finance/MoneyTrend';
import { ReceivablesStrip } from '@/pages/finance/XeroLedger';
import { SupplierBillsStrip } from '@/pages/finance/SupplierBillsPage';
import { PropertiesStrip } from '@/pages/properties/PropertiesPage';
import OwedToUsPage from '@/pages/finance/OwedToUsPage';
import SupplierBillsPage from '@/pages/finance/SupplierBillsPage';
import AccountsPage, { AccountsStrip } from '@/pages/accounts/AccountsPage';
import OwnerStatementsPage, { OwnerStatementsStrip } from '@/pages/owner-statements/OwnerStatementsPage';
import PropertyAliasesPage from '@/pages/properties/PropertyAliasesPage';
import ListingsWidget from '@/pages/listings-widget';
import { MoneyPanels, formatPounds } from '@/components/overview/MoneyPanels';
import { NeedsAttention } from '@/components/overview/NeedsAttention';
import { PresenceIndicator, usePresenceHeartbeat } from '@/components/presence/PresenceIndicator';
import { BackgroundNotices, NoticeBell } from '@/components/notices/BackgroundNotices';
import { HelpButton } from '@/components/help/HelpButton';
import {
  AccessRestrictedPage,
  AuthLandingPage,
  AuthLoadingPage,
  SignInPage,
} from '@/pages/auth';
import { isAllowedStaffEmail } from '@/lib/staff-email';

// Browsers that used the old prototype still hold its demo records under this key.
const LEGACY_DEMO_STORAGE = 'hinkley-pms-demo-v1';
const navGroups = [
  { label: 'CORE', items: [['/dashboard', 'Overview', LayoutDashboard], ['/properties', 'Properties', Building2], ['/property-aliases', 'Property aliases', Tags]] },
  { label: 'OPERATIONS', items: [['/checklist', 'Daily checklist', ListChecks], ['/messages', 'Messages', MessagesSquare], ['/leads', 'Leads', UserPlus], ['/calendar', 'Calendar', CalendarDays], ['/occupancy', 'Occupancy', Users], ['/stays', 'Stays', BedDouble], ['/performance', 'Performance', TrendingUp], ['/compliance', 'Compliance', ShieldCheck], ['/actions', 'Actions', ClipboardList], ['/maintenance', 'Maintenance', Wrench]] },
  { label: 'FINANCE', items: [['/rent', 'Rent', Wallet], ['/receivables', 'Owed to us', FileText], ['/bills', 'Supplier bills', FileSearch], ['/accounts', 'Accounts', BookOpenCheck], ['/owner-statements', 'Owner statements', ScrollText]] },
] as const;
const initials = (s: string) => s.split(' ').map(a => a[0]).slice(0, 2).join('').toUpperCase();
const greeting = (date: Date) => date.getHours() < 12 ? 'Good morning' : date.getHours() < 18 ? 'Good afternoon' : 'Good evening';
const queryClient = new QueryClient();

function AppShell() {
  const [path] = useLocation();
  const { user } = useUser();
  const { signOut } = useClerk();
  const profileEmail = user?.primaryEmailAddress?.emailAddress ?? '';
  const metadataName = typeof user?.unsafeMetadata?.fullName === 'string' ? user.unsafeMetadata.fullName.trim() : '';
  const profileName = metadataName || user?.fullName || profileEmail.split('@')[0] || 'Hinkley staff';
  const profileInitials = initials(profileName);
  usePresenceHeartbeat(profileName);
  const [global, setGlobal] = useState('');
  const [branch, setBranch] = useState('all');
  const [toast, setToast] = useState('');
  const [sideOpen, setSideOpen] = useState(false);
  const allCompliance = complianceQuery();
  const expiredCount = useGetCompliance(allCompliance.params, allCompliance.options).data?.rows.filter(row => row.status === 'expired').length ?? 0;
  const rentToMatch = useGetFinanceBankFeed(bankFeedQueryOptions).data?.lines.filter(line => line.possibleMatch).length ?? 0;
  const cohoStatusQuery = useGetCohoStatus({ query: { queryKey: getGetCohoStatusQueryKey(), refetchInterval: 15_000 } });
  const cohoConfigured = cohoStatusQuery.data?.configured === true;
  const cohoPropertiesQuery = useListCohoProperties({ page: 1, pageSize: 100 }, { query: { queryKey: getListCohoPropertiesQueryKey({ page: 1, pageSize: 100 }), enabled: cohoConfigured, refetchInterval: 60_000 } });
  const cohoProperties = cohoPropertiesQuery.data?.items ?? [];
  const cohoLocationGroups = useMemo(() => {
    const grouped = new Map<string, CohoProperty[]>();
    for (const property of cohoProperties) {
      const location = property.location?.trim() || 'Other locations';
      const group = grouped.get(location) ?? [];
      group.push(property);
      grouped.set(location, group);
    }
    return Array.from(grouped.entries())
      .map(([location, properties]) => ({ location, properties: properties.sort((a, b) => (a.name ?? a.reference ?? '').localeCompare(b.name ?? b.reference ?? '')) }))
      .sort((a, b) => a.location.localeCompare(b.location));
  }, [cohoProperties]);
  const selectedProperty = branch === 'all' ? undefined : cohoProperties.find(property => property.reference === branch);
  const selectedPropertyName = selectedProperty?.name ?? 'All properties';
  const selectedPropertyReference = branch === 'all' ? undefined : branch;
  useEffect(() => { try { localStorage.removeItem(LEGACY_DEMO_STORAGE); } catch { /* storage unavailable */ } }, []);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 2600); return () => clearTimeout(t); }, [toast]);
  useEffect(() => { setSideOpen(false); }, [path]);
  const nav = <>{navGroups.map(group => <div className="nav-group" key={group.label}><div className="nav-label">{group.label}</div>{group.items.map(([href, label, Icon]) => <Link href={href} key={href} className={'nav-link ' + (path === href || path.startsWith(`${href}/`) ? 'active' : '')} data-testid={`link-nav-${label.toLowerCase().replaceAll(' ', '-')}`}><Icon size={15} /><span>{label}</span>{href === '/compliance' && expiredCount > 0 && <span className="nav-badge" title={`${expiredCount} expired compliance ${expiredCount === 1 ? 'item' : 'items'}`} aria-label={`${expiredCount} expired`}>{expiredCount}</span>}{href === '/rent' && rentToMatch > 0 && <span className="nav-badge info" title={`${rentToMatch} ${rentToMatch === 1 ? 'payment looks' : 'payments look'} like overdue rent, ready to match in COHO`} aria-label={`${rentToMatch} ready to match`}>{rentToMatch}</span>}</Link>)}</div>)}</>;
  const term = global.trim().toLowerCase();
  const globalResults = term
    ? cohoProperties
      .filter(property => `${property.name ?? ''} ${property.reference ?? ''} ${property.location ?? ''}`.toLowerCase().includes(term))
      .slice(0, 6)
    : [];
  const chooseProperty = (property: CohoProperty) => {
    if (!property.reference) return;
    setBranch(property.reference);
    setGlobal('');
    setToast(`Showing ${property.name || property.reference}`);
  };
  return <div className="app-shell">
    {sideOpen && <div className="mobile-overlay show" onClick={() => setSideOpen(false)} />}
    <aside className={'sidebar ' + (sideOpen ? 'open' : '')}><Link href="/dashboard" className="brand" data-testid="link-brand"><span className="brand-mark"><House size={17} /></span><span className="brand-name">Hinkley Homes<span className="brand-sub">Property operations</span></span></Link>
      <div className="nav-scroll">{nav}</div><div className="side-foot"><div className="avatar">{profileInitials}</div><div className="side-profile-copy"><strong>{profileName}</strong><small>Staff account</small></div><button className="icon-btn" title="Sign out" aria-label="Sign out" onClick={() => void signOut({ redirectUrl: basePath || '/' })} data-testid="button-signout-sidebar"><LogOut size={14} /></button></div>
    </aside>
    <div className="main-area">
      <header className="topbar"><button className="icon-btn mobile-toggle" onClick={() => setSideOpen(true)} aria-label="Open navigation"><Menu size={19} /></button>
        <div className="global-search"><Search size={15} /><input value={global} onChange={e => setGlobal(e.target.value)} placeholder="Search COHO properties…" aria-label="Search properties" data-testid="input-global-search" />{global && <button className="icon-btn" onClick={() => setGlobal('')} aria-label="Clear search"><X size={13} /></button>}</div>
        <div className="top-spacer" /><select className="top-branch" value={branch} onChange={e => setBranch(e.target.value)} aria-label="Location and property"><option value="all">All properties</option>{cohoLocationGroups.map(group => <optgroup key={group.location} label={group.location}>{group.properties.map(property => <option key={property.reference ?? property.name} value={property.reference ?? ''} disabled={!property.reference}>{property.name || property.reference || 'Unnamed property'}</option>)}</optgroup>)}{cohoProperties.length === 0 && <option value="unavailable" disabled>{cohoStatusQuery.isLoading || cohoPropertiesQuery.isLoading ? 'Loading COHO properties…' : cohoConfigured ? 'No COHO properties available' : 'COHO key needed'}</option>}</select><HelpButton /><NoticeBell /><PresenceIndicator /><div className="top-profile" data-testid="user-profile-badge"><div className="avatar">{profileInitials}</div><div className="top-profile-copy"><strong>{profileName}</strong><span>{profileEmail}</span></div><button className="top-signout" type="button" title="Sign out" aria-label="Sign out" onClick={() => void signOut({ redirectUrl: basePath || '/' })} data-testid="button-signout"><LogOut size={14} /></button></div>
        {term && <div style={{ position: 'absolute', top: 52, left: 62, width: 390, maxWidth: 'calc(100vw - 85px)', background: '#fff', border: '1px solid #e4e9ed', borderRadius: 8, boxShadow: '0 12px 34px #1b29361c', zIndex: 50, padding: 5 }}>
          {globalResults.length ? globalResults.map(property => <button key={property.reference ?? property.name} type="button" onClick={() => chooseProperty(property)} disabled={!property.reference} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '9px 10px', background: 'none', border: 0, color: '#344256', borderRadius: 5, cursor: 'pointer', font: 'inherit' }}><b style={{ fontSize: 13 }}>{property.name || property.reference}</b><span style={{ display: 'block', fontSize: 12, color: '#8793a0', marginTop: 3 }}>{[property.location, `${property.rooms?.length ?? 0} rooms`].filter(Boolean).join(' · ')}</span></button>)
            : <div style={{ padding: '9px 10px', fontSize: 12, color: '#8793a0' }}>{cohoConfigured ? 'No COHO properties match.' : 'COHO is not configured.'}</div>}
        </div>}
      </header>
      <main className="content">
        <Switch>
          <Route path="/dashboard"><Overview profileName={profileName} configured={cohoConfigured} statusLoading={cohoStatusQuery.isLoading} properties={selectedProperty ? [selectedProperty] : cohoProperties} propertiesLoading={cohoPropertiesQuery.isLoading} propertyName={selectedPropertyName} propertyReference={selectedPropertyReference} /></Route>
          <Route path="/calendar"><CalendarPage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/actions"><ActionsPage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/occupancy"><OccupancyPage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/stays" component={StaysPage} />
          <Route path="/checklist" component={ChecklistPage} />
          <Route path="/leads" component={LeadsPage} />
          <Route path="/messages" component={MessagesPage} />
          <Route path="/performance"><PerformancePage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/compliance"><CompliancePage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/rent"><RentPage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/receivables" component={OwedToUsPage} />
          <Route path="/bills" component={SupplierBillsPage} />
          <Route path="/accounts" component={AccountsPage} />
          <Route path="/owner-statements" component={OwnerStatementsPage} />
          <Route path="/finance"><FinanceRedirect from="/finance" /></Route>
          <Route path="/bank-feed"><FinanceRedirect from="/bank-feed" /></Route>
          <Route path="/invoices"><FinanceRedirect from="/invoices" /></Route>
          <Route path="/checks"><FinanceRedirect from="/checks" /></Route>
          <Route path="/property-aliases" component={PropertyAliasesPage} />
          <Route path="/maintenance"><CohoMaintenancePage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/properties"><PropertiesPage selectedPropertyReference={selectedPropertyReference} /></Route>
          <Route path="/properties/:id">{(params) => <PropertyDetailPage id={decodeURIComponent(params.id)} />}</Route>
          <Route component={NotFound} />
        </Switch>
      </main>
    </div>
    {toast && <div className="toast-msg" role="status">{toast}</div>}
    <BackgroundNotices />
  </div>;
}

function PageHeader({ title, subtitle, eyebrow, children }: { title: string; subtitle: string; eyebrow?: string; children?: ReactNode }) { return <div className="page-head"><div><div className="eyebrow">{eyebrow || 'Hinkley Homes · Operations'}</div><h1 className="page-title">{title}</h1><p className="page-sub">{subtitle}</p></div><div className="head-actions">{children}</div></div>; }
function SmallMetric({ label, value, foot, icon, href }: { label: string; value: string; foot: string; icon: ReactNode; href?: string }) { const body = <><div className="metric-top">{label}<span style={{ color: '#559582' }}>{icon}</span></div><div className="metric-value">{value}</div><div className="metric-foot">{foot}</div></>; return href ? <Link href={href} className="panel metric-small metric-link">{body}</Link> : <div className="panel metric-small">{body}</div>; }

function Overview({ profileName, configured, statusLoading, properties, propertiesLoading, propertyName, propertyReference }: { profileName: string; configured: boolean; statusLoading: boolean; properties: CohoProperty[]; propertiesLoading: boolean; propertyName: string; propertyReference?: string }) {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekEnd = new Date(todayStart.getTime() + 7 * 86_400_000);
  const calendarParams = useMemo(() => ({ fromDate: todayStart.toISOString() }), [todayStart.getTime()]);
  const calendarQuery = useListCohoCalendar(calendarParams, { query: { queryKey: getListCohoCalendarQueryKey(calendarParams), enabled: configured } });
  const upcoming = (calendarQuery.data?.items ?? [])
    .filter(entry => (!propertyReference || entry.propertyReference === propertyReference) && new Date(entry.entryDate) < weekEnd)
    .slice(0, 5);
  const moneyQuery = useGetMoneyOverview({ query: { queryKey: getGetMoneyOverviewQueryKey(), refetchInterval: 5 * 60_000 } });
  const coho = moneyQuery.data?.coho;
  const cohoMoney = coho && !coho.error ? coho : undefined;
  const arrearsInScope = (cohoMoney?.arrears ?? []).filter(item => !propertyReference || item.propertyReference === propertyReference);
  const collectedShare = cohoMoney?.dueThisMonth ? Math.round((cohoMoney.paidThisMonth / cohoMoney.dueThisMonth) * 100) : null;
  const moneyValue = (value?: number) => moneyQuery.isLoading ? '…' : value === undefined ? '—' : formatPounds(value);
  const companies = moneyQuery.data?.xero.companies.filter(company => !company.error) ?? [];
  const bankTotals = companies.map(company => company.bankTotal).filter((total): total is number => total !== null);
  const unreconciled = companies.reduce((sum, company) => sum + company.unreconciledCount, 0);
  const oldestUnreconciled = companies.map(company => company.oldestUnreconciled).filter((date): date is string => !!date).sort()[0];
  return <>
    <div className="dashboard-hero"><PageHeader title="Operations overview" subtitle={`${propertyName} · ${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`} eyebrow={`${greeting(now)}, ${profileName.split(' ')[0]}`} /></div>
    <div className="hh-overview">
    {!statusLoading && !configured && <p className="hh-props-alert" role="alert"><PlugZap size={14} /> COHO is not connected: add the COHO API key to see tenants, rent and compliance.</p>}
    <div className="metric-row2" style={{ gridTemplateColumns: 'repeat(4,minmax(0,1fr))' }}>
      <SmallMetric label="Rent collected" value={moneyValue(cohoMoney?.paidThisMonth)} foot={cohoMoney ? `of ${formatPounds(cohoMoney.dueThisMonth)} due this month${collectedShare === null ? '' : ` (${collectedShare}%)`}${propertyReference ? ' · all properties' : ''}` : 'This month, from COHO'} icon={<PoundSterling size={14} />} href="/rent" />
      <SmallMetric label="Overdue rent" value={propertyReference ? moneyValue(cohoMoney ? arrearsInScope.reduce((sum, item) => sum + item.outstanding, 0) : undefined) : moneyValue(cohoMoney?.overdue)} foot={cohoMoney ? (arrearsInScope.length ? `${arrearsInScope.length} ${arrearsInScope.length === 1 ? 'tenancy' : 'tenancies'} in arrears` : 'No arrears') : 'From COHO credit control'} icon={<AlertTriangle size={14} />} href="/rent?tab=bank" />
      <SmallMetric label="Balance in Xero" value={moneyQuery.isLoading ? '…' : bankTotals.length ? formatPounds(bankTotals.reduce((sum, total) => sum + total, 0)) : '—'} foot={bankTotals.length ? `Across ${bankTotals.length} ${bankTotals.length === 1 ? 'company' : 'companies'} · lags the bank until reconciled` : 'From Xero'} icon={<Landmark size={14} />} href="/accounts" />
      <SmallMetric label="Unmatched in Xero" value={moneyQuery.isLoading ? '…' : companies.length ? unreconciled.toString() : '—'} foot={unreconciled && oldestUnreconciled ? `Oldest from ${new Date(`${oldestUnreconciled}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(oldestUnreconciled.slice(0, 4) === String(now.getFullYear()) ? {} : { year: 'numeric' }) })}` : companies.length ? 'Nothing unmatched' : 'From Xero'} icon={<Wallet size={14} />} href="/accounts" />
    </div>
    <ChecklistStrip />
    <section className="panel arrival-panel"><div className="panel-head"><div><div className="panel-title">Coming up in COHO</div><div className="panel-caption">Tenancies, viewings, repairs and COHO actions in the next 7 days</div></div><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}><Link href="/maintenance" className="button" style={{ textDecoration: 'none' }}><Wrench size={13} /> Maintenance</Link><Link href="/actions" className="button" style={{ textDecoration: 'none' }}><ClipboardList size={13} /> Actions</Link><Link href="/calendar" className="button" style={{ textDecoration: 'none' }}>Open calendar <ArrowUpRight size={13} /></Link></div></div>
      {!configured ? <div className="empty-state"><PlugZap size={21} /><h3>COHO is not configured</h3><p>Add the COHO API key to see live activity.</p></div>
        : calendarQuery.isLoading ? <div className="empty-state"><CalendarDays size={21} /><h3>Loading COHO activity…</h3></div>
          : calendarQuery.isError ? <div className="empty-state"><CalendarDays size={21} /><h3>COHO activity could not be loaded</h3><p>Try again in a moment.</p></div>
            : upcoming.length ? <div className="arrival-list">{upcoming.map(entry => <div className="arrival-row" key={entry.id}>
              <div className="guest-cell"><span className="guest-initial">{initials(entry.title || entry.entryType || 'C')}</span><div><strong>{entry.title || calendarTypeLabel(entry.entryType)}</strong><span className="secondary-text">{entry.personName || calendarTypeLabel(entry.entryType)}</span></div></div>
              <div><span className="secondary-text">Property</span><strong>{entry.propertyName || entry.propertyReference || '—'}</strong></div>
              <div><span className="secondary-text">When</span><strong>{new Date(entry.entryDate).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}</strong></div>
              <span className="status upcoming">{calendarTypeLabel(entry.entryType || entry.source)}</span>
            </div>)}</div>
              : <div className="empty-state"><CalendarDays size={21} /><h3>Nothing scheduled this week</h3><p>COHO has no activity for {propertyName.toLowerCase() === 'all properties' ? 'any property' : propertyName} in the next 7 days.</p></div>}
    </section>
    <MessagesStrip />
    <LeadsStrip />
    <PerformanceStrip propertyReference={propertyReference} />
    <StaysStrip />
    <MoneyPanels data={moneyQuery.data} loading={moneyQuery.isLoading} failed={moneyQuery.isError} propertyReference={propertyReference} lead={<NeedsAttention money={moneyQuery.data} propertyReference={propertyReference} />} />
    <MoneyTrend side={<OccupancyCard propertyReference={propertyReference} />} />
    <ReceivablesStrip />
    <SupplierBillsStrip />
    <AccountsStrip />
    <OwnerStatementsStrip />
    <PropertiesStrip />
    </div>
  </>;
}

const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const clerkPubKey = publishableKeyFromHost(window.location.hostname, import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;
if (!clerkPubKey) throw new Error('Missing VITE_CLERK_PUBLISHABLE_KEY.');
const clerkAppearance = {
  theme: shadcn,
  cssLayerName: 'clerk',
  options: { logoPlacement: 'inside' as const, logoLinkUrl: basePath || '/', logoImageUrl: `${window.location.origin}${basePath}/logo.svg` },
  variables: { colorPrimary: '#267966', colorForeground: '#e8edf5', colorMutedForeground: '#99a6ba', colorDanger: '#ef8e91', colorBackground: '#172337', colorInput: '#111b2b', colorInputForeground: '#edf2f7', colorNeutral: '#34425a', fontFamily: '"DM Sans", sans-serif', fontSize: '0.9375rem', borderRadius: '0.7rem' }
};
// The old Finance pages (Rent & fees, Rent bank feed, Invoices, Finance checks) became Rent, Owed to us and Supplier bills; old links land on the same tab, keeping their filters.
function financeRedirectTarget(from: string, search: string): string {
  const params = new URLSearchParams(search); const tab = params.get('tab') ?? ''; params.delete('tab');
  const to = (path: string, extra: Record<string, string> = {}) => { for (const [key, value] of Object.entries(extra)) params.set(key, value); return `${path}${params.size ? `?${params}` : ''}`; };
  if (from === '/finance') return to('/rent');
  if (from === '/bank-feed') return to('/rent', { tab: 'bank' });
  if (from === '/invoices') return tab === 'bills' ? to('/bills', { tab: 'pay' }) : tab === 'inbox' || tab === 'review' ? to('/bills', { tab }) : to('/receivables');
  if (tab === 'alerts' || tab === 'coding') return to('/bills', { tab });
  if (tab === 'reminders') return to('/receivables', { tab: 'reminders' });
  const ledger = params.get('ledger'); const order = params.get('priority') === '1' ? 'act' : params.get('changed') === '1' ? 'changed' : 'priority';
  for (const key of ['ledger', 'priority', 'changed']) params.delete(key);
  return ledger === 'payable' ? to('/bills', { tab: 'pay', order }) : to('/receivables', { order });
}
function FinanceRedirect({ from }: { from: string }) { const search = useSearch(); return <Redirect to={financeRedirectTarget(from, search)} replace />; }
function HomeRedirect() { const { isLoaded, isSignedIn } = useAuth(); if (!isLoaded) return <AuthLoadingPage />; return isSignedIn ? <Redirect to="/dashboard" /> : <AuthLandingPage />; }
function SignedOutOnly({ children }: { children: ReactNode }) { const { isLoaded, isSignedIn } = useAuth(); if (!isLoaded) return <AuthLoadingPage />; return isSignedIn ? <Redirect to="/dashboard" /> : <>{children}</>; }
function ProtectedCRM() { const { isLoaded, isSignedIn } = useAuth(); const { user, isLoaded: userLoaded } = useUser(); const { signOut } = useClerk(); if (!isLoaded || !userLoaded) return <AuthLoadingPage />; if (!isSignedIn) return <Redirect to="/sign-in" />; const email = user?.primaryEmailAddress?.emailAddress ?? ''; if (!isAllowedStaffEmail(email)) return <AccessRestrictedPage onSignOut={() => void signOut({ redirectUrl: basePath || '/' })} />; return <AppShell />; }
function ClerkQueryClientCacheInvalidator() { const { addListener } = useClerk(); const client = useRef<string | null | undefined>(undefined); useEffect(() => addListener(({ user }) => { const userId = user?.id ?? null; if (client.current !== undefined && client.current !== userId) queryClient.clear(); client.current = userId; }), []); return null; }
function RoutedErrorBoundary({ children }: { children: ReactNode }) { const [location] = useLocation(); return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>; }
function Router() { return <RoutedErrorBoundary><Switch><Route path="/" component={HomeRedirect} /><Route path="/sign-in/*?" component={() => <SignedOutOnly><SignInPage /></SignedOutOnly>} /><Route path="/sign-up/*?"><Redirect to="/sign-in" replace /></Route><Route path="/dashboard" component={ProtectedCRM} /><Route path="/calendar" component={ProtectedCRM} /><Route path="/actions" component={ProtectedCRM} /><Route path="/occupancy" component={ProtectedCRM} /><Route path="/stays" component={ProtectedCRM} /><Route path="/checklist" component={ProtectedCRM} /><Route path="/leads" component={ProtectedCRM} /><Route path="/messages" component={ProtectedCRM} /><Route path="/performance" component={ProtectedCRM} /><Route path="/compliance" component={ProtectedCRM} /><Route path="/finance" component={ProtectedCRM} /><Route path="/bank-feed" component={ProtectedCRM} /><Route path="/invoices" component={ProtectedCRM} /><Route path="/checks" component={ProtectedCRM} /><Route path="/rent" component={ProtectedCRM} /><Route path="/receivables" component={ProtectedCRM} /><Route path="/bills" component={ProtectedCRM} /><Route path="/accounts" component={ProtectedCRM} /><Route path="/owner-statements" component={ProtectedCRM} /><Route path="/property-aliases" component={ProtectedCRM} /><Route path="/maintenance" component={ProtectedCRM} /><Route path="/properties" component={ProtectedCRM} /><Route path="/properties/:id" component={ProtectedCRM} /><Route path="/widget" component={ListingsWidget} /><Route component={NotFound} /></Switch></RoutedErrorBoundary>; }
function ClerkApp() { const [, setLocation] = useLocation(); function stripBase(path: string) { return basePath && path.startsWith(basePath) ? path.slice(basePath.length) || '/' : path; } return <ClerkProvider publishableKey={clerkPubKey} proxyUrl={clerkProxyUrl} appearance={clerkAppearance} signInUrl={`${basePath}/sign-in`} signUpUrl={`${basePath}/sign-in`} localization={{ signIn: { start: { title: 'Welcome back', subtitle: 'Sign in to access your Hinkley Homes staff account' } }, signUp: { start: { title: 'Create your account', subtitle: 'Use your Hinkley Homes company email to register' } } }} routerPush={to => setLocation(stripBase(to))} routerReplace={to => setLocation(stripBase(to), { replace: true })}><QueryClientProvider client={queryClient}><TooltipProvider><ClerkQueryClientCacheInvalidator /><Router /><Toaster /></TooltipProvider></QueryClientProvider></ClerkProvider>; }
function App() { return <WouterRouter base={basePath}><ClerkApp /></WouterRouter>; }
export default App;
