import { createRouter, createWebHistory } from 'vue-router';
import LoginView from '../views/LoginView.vue';
import DashboardView from '../views/DashboardView.vue';
const PartnerListView = () => import('../views/partners/PartnerListView.vue');
const PartnerDetailView = () => import('../views/partners/PartnerDetailView.vue');
const PenaltyGradeView = () => import('../views/partners/PenaltyGradeView.vue');
const ProductListView = () => import('../views/products/ProductListView.vue');
const ReviewQueueView = () => import('../views/products/ReviewQueueView.vue');
const LedgerAuditView = () => import('../views/LedgerAuditView.vue');
const BannerView = () => import('../views/marketing/BannerView.vue');
const ExhibitionView = () => import('../views/marketing/ExhibitionView.vue');
const FlashSaleView = () => import('../views/marketing/FlashSaleView.vue');
const NotificationSendView = () => import('../views/marketing/NotificationSendView.vue');
const CategoriesView = () => import('../views/CategoriesView.vue');
const CouponsView = () => import('../views/CouponsView.vue');
const ReviewsView = () => import('../views/ReviewsView.vue');
const OrderListView = () => import('../views/orders/OrderListView.vue');
const OrderDetailView = () => import('../views/orders/OrderDetailView.vue');
const ClaimListView = () => import('../views/claims/ClaimListView.vue');
const UsersView = () => import('../views/UsersView.vue');
const BusinessEntitiesView = () => import('../views/BusinessEntitiesView.vue');
const SuppliersView = () => import('../views/SuppliersView.vue');
const SupplierIntegrationView = () => import('../views/SupplierIntegrationView.vue');
const FinanceReconciliationView = () => import('../views/finance/ReconciliationView.vue');
const SettlementBatchView = () => import('../views/finance/SettlementBatchView.vue');
const PayoutApprovalView = () => import('../views/finance/PayoutApprovalView.vue');
const PolicyView = () => import('../views/finance/PolicyView.vue');
const FxRatesView = () => import('../views/finance/FxRatesView.vue');
const ApplicationListView = () => import('../views/partners/ApplicationListView.vue');
const ApplicationDetailView = () => import('../views/partners/ApplicationDetailView.vue');
const SecurityView = () => import('../views/SecurityView.vue');
const AuditLogView = () => import('../views/AuditLogView.vue');
const InquiriesView = () => import('../views/InquiriesView.vue');
const FaqView = () => import('../views/FaqView.vue');
const ShippingZonesView = () => import('../views/ShippingZonesView.vue');
const ShipBadgePolicyView = () => import('../views/shipping/ShipBadgePolicyView.vue');
const LegalDocumentsView = () => import('../views/legal/LegalDocumentsView.vue');
import NotFoundView from '../views/NotFoundView.vue';
// Every other screen is its own chunk: an operator downloads only what they open.

// P1-A01: client-side route roles mirror the server ROLE_PERMISSIONS read side
// (gateway lib/admin-policy.js). The server still denies every unauthorized API
// call; this keeps operators from opening screens that can only render denied.
const ALL = ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS', 'CS', 'PRIVACY_OFFICER'];

const routes = [
  { path: '/login', name: 'login', component: LoginView },
  { path: '/', name: 'dashboard', component: DashboardView, meta: { roles: ALL } },
  { path: '/products', name: 'products', component: ProductListView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS', 'CS'] } },
  { path: '/products/review-queue', name: 'products-review-queue', component: ReviewQueueView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/partners', name: 'partners', component: PartnerListView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/partners/:id', name: 'partner-detail', component: PartnerDetailView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/partners/penalties-grades', name: 'penalties-grades', component: PenaltyGradeView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/ledger', name: 'ledger', component: LedgerAuditView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/orders', name: 'orders', component: OrderListView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS', 'CS'] } },
  { path: '/orders/:id', name: 'order-detail', component: OrderDetailView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS', 'CS'] } },
  { path: '/claims', name: 'claims', component: ClaimListView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/users', name: 'users', component: UsersView, meta: { roles: ['SUPER_ADMIN', 'CS', 'PRIVACY_OFFICER'] } },
  { path: '/reviews', name: 'reviews', component: ReviewsView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS', 'CS'] } },
  { path: '/coupons', name: 'coupons', component: CouponsView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/categories', name: 'categories', component: CategoriesView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS', 'CS'] } },
  { path: '/marketing', redirect: '/marketing/banners' },
  { path: '/marketing/banners', name: 'marketing-banners', component: BannerView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/marketing/exhibitions', name: 'marketing-exhibitions', component: ExhibitionView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/marketing/flash-sales', name: 'marketing-flash-sales', component: FlashSaleView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/marketing/notifications', name: 'marketing-notifications', component: NotificationSendView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/business', name: 'business', component: BusinessEntitiesView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/suppliers', name: 'suppliers', component: SuppliersView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/supplier-integrations', name: 'supplier-integrations', component: SupplierIntegrationView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/reconciliation', name: 'reconciliation', component: FinanceReconciliationView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/finance/batches', name: 'finance-batches', component: SettlementBatchView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/finance/payout-requests', name: 'finance-payout-requests', component: PayoutApprovalView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/finance/policies', name: 'finance-policies', component: PolicyView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/finance/fx-rates', name: 'finance-fx-rates', component: FxRatesView, meta: { roles: ['SUPER_ADMIN', 'FINANCE'] } },
  { path: '/partner-applications', name: 'partner-applications', component: ApplicationListView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/partner-applications/:id', name: 'partner-application-detail', component: ApplicationDetailView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/security', name: 'security', component: SecurityView, meta: { roles: ALL } },
  { path: '/audit-log', name: 'audit-log', component: AuditLogView, meta: { roles: ['SUPER_ADMIN', 'PRIVACY_OFFICER'] } },
  { path: '/inquiries', name: 'inquiries', component: InquiriesView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS', 'CS'] } },
  { path: '/faqs', name: 'faqs', component: FaqView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS', 'CS'] } },
  { path: '/shipping-zones', name: 'shipping-zones', component: ShippingZonesView, meta: { roles: ['SUPER_ADMIN', 'OPERATIONS'] } },
  { path: '/shipping/badges', name: 'shipping-badges', component: ShipBadgePolicyView, meta: { roles: ['SUPER_ADMIN', 'FINANCE', 'OPERATIONS'] } },
  { path: '/legal-documents', name: 'legal-documents', component: LegalDocumentsView, meta: { roles: ['SUPER_ADMIN'] } },
  { path: '/:pathMatch(.*)*', name: 'not-found', component: NotFoundView }
];

const router = createRouter({
  history: createWebHistory(),
  routes
});

// Auth guard lives in main.ts (checks the JWT stored by LoginView).

export default router;
