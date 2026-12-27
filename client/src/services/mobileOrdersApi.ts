import { apiClient } from './apiClient';

export interface MobileOrder {
    trip?:{state:string;stage?:string;assignment?:string;picked?:number;onWay?:number;arrived?:number;ended:boolean};
    id: string;
    /** Mobile app customer record (for shop actions such as password reset). */
    customer_id?: string;
    order_number: string;
    status: string;
    subtotal: number;
    tax_total: number;
    delivery_fee: number;
    grand_total: number;
    payment_method: string;
    payment_status: string;
    delivery_address: string;
    /** Stage 3: Haversine routing metadata */
    assigned_branch_id?: string | null;
    assigned_branch_name?: string | null;
    distance_km?: number | null;
    /** Stage 5: rider assignment */
    rider_id?: string | null;
    delivery_order_id?: string | null;
    delivery_status?: string | null;
    rider_name?: string | null;
    rider_phone?: string | null;
    rider_distance_km?: number | null;
    /** Stage 8: live rider GPS + distance to drop-off (POS) */
    rider_latitude?: number | null;
    rider_longitude?: number | null;
    rider_operational_status?: 'AVAILABLE' | 'BUSY' | 'OFFLINE' | string | null;
    rider_to_dropoff_km?: number | null;
    delivery_lat?: number | null;
    delivery_lng?: number | null;
    delivery_notes?: string;
    /** Customer-chosen delivery time (home delivery); also shown to POS and rider */
    estimated_delivery_at?: string | null;
    customer_phone: string;
    customer_name: string;
    /** True when POS staff marked the loyalty member (mobile app customer) as verified. */
    customer_mobile_verified?: boolean;
    customer_email?: string | null;
    /** Total mobile orders placed by this customer (including current). */
    customer_order_count?: number;
    /** Loyalty tier from linked member (e.g. Silver, Gold). */
    customer_loyalty_tier?: string | null;
    pos_synced: boolean;
    order_source?: string;
    converted_from_voice_order_id?: string | null;
    /** Linked voice order status (e.g. InvoiceCreated until customer approves in app). */
    voice_order_status?: string | null;
    created_at: string;
    updated_at: string;
    items?: MobileOrderItem[];
    status_history?: MobileOrderStatusHistory[];
}

export interface MobileOrderItem {
    id: string;
    product_id: string;
    product_name: string;
    product_sku: string;
    quantity: number;
    unit_price: number;
    tax_amount: number;
    discount_amount: number;
    subtotal: number;
}

export interface MobileOrderStatusHistory {
    id: string;
    from_status: string;
    to_status: string;
    changed_by: string;
    changed_by_type: string;
    note: string;
    created_at: string;
}

export interface MobileOrderingSettings {
    tenant_id: string;
    is_enabled: boolean;
    minimum_order_amount: number;
    delivery_fee: number;
    free_delivery_above: number | null;
    max_delivery_radius_km: number | null;
    auto_confirm_orders: boolean;
    order_acceptance_start: string;
    order_acceptance_end: string;
    estimated_delivery_minutes: number;
    /** Minutes a Pending order may hold stock before auto-cancel (server clamps 5–10080). */
    pending_reservation_ttl_minutes?: number;
    rider_assignment_mode: 'auto' | 'manual' | 'third_party';
    /** When true and Twilio credentials + sender are set, mobile signup requires SMS OTP. */
    signup_otp_enabled?: boolean;
    twilio_account_sid?: string | null;
    /** Returned only from GET; omit or leave empty on PUT to keep stored token. */
    twilio_auth_token?: string | null;
    /** True when a Twilio Auth Token is stored server-side (GET only). */
    twilio_auth_token_set?: boolean;
    /** Twilio Messaging Service SID (MG…). Preferred over From number if both set. */
    twilio_messaging_service_sid?: string | null;
    /** Twilio sender phone in E.164 if not using a Messaging Service. */
    twilio_from_number?: string | null;
}

/** POS Mobile Orders — rider roster + aggregate availability (from GET /shop/mobile-orders/riders-overview). */
export interface PosRidersOverview {
    riders: {
        id: string;
        name: string;
        phone_number: string;
        is_active: boolean;
        status: string;
        current_latitude?: string | number | null;
        current_longitude?: string | number | null;
    }[];
    stats: {
        total: number;
        active_accounts: number;
        inactive_accounts: number;
        available: number;
        busy: number;
        offline: number;
        open_deliveries: number;
    };
}

export interface HomePromoSlide {
    image_url: string;
    link_type?: 'none' | 'products' | 'offers' | 'deals' | 'recipes' | 'voice_order' | 'budget' | 'utilities' | 'feedback' | 'custom';
    link_url?: string | null;
    title?: string | null;
}

export interface ShopBranding {
    slug: string | null;
    logo_url: string | null;
    logo_dark_url?: string | null;
    brand_color?: string;
    primary_color?: string;
    secondary_color?: string;
    accent_color?: string;
    font_family?: string;
    theme_mode?: string;
    address?: string | null;
    lat?: number | null;
    lng?: number | null;
    company_name: string;
    branchId?: string | null;
    branch_name?: string | null;
    branch_location?: string | null;
    home_promo_slides?: HomePromoSlide[];
    home_promo_interval_seconds?: number;
}

export interface MobileOnlineUser {
    customer_id: string;
    customer_name: string | null;
    customer_phone: string;
    last_seen_at: string;
    current_page: string | null;
    cart_item_count: number;
    cart_total: number;
    registered_at: string;
    last_login_at: string | null;
}

export interface MobileUsersStats {
    online_now: number;
    active_today: number;
    total_registered: number;
    browsing: number;
    shopping: number;
    total_cart_value: number;
}

export interface MobileOnlineUsersResponse {
    users: MobileOnlineUser[];
    stats: MobileUsersStats;
}

/** Users who used the app or logged in at least once today (shop server local calendar day). */
export interface MobileActiveTodayUser {
    customer_id: string;
    customer_name: string | null;
    customer_phone: string;
    last_seen_at: string | null;
    current_page: string | null;
    cart_item_count: number;
    cart_total: number;
    registered_at: string;
    last_login_at: string | null;
    is_online: boolean;
}

export interface MobileActiveTodayUsersResponse {
    users: MobileActiveTodayUser[];
    stats: { active_today: number };
}

/** GET /shop/mobile-orders/reserved-stock-report */
export interface MobileReservedStockReport {
    summary: {
        total_reserved_quantity: number;
        inventory_rows_with_reservation: number;
        distinct_products_with_reservation: number;
        warehouses_with_reservation: number;
        open_mobile_orders: number;
    };
    lines: Array<{
        product_id: string;
        sku: string;
        product_name: string;
        warehouse_id: string;
        warehouse_name: string;
        quantity_on_hand: number;
        quantity_reserved: number;
        available_hint: number;
    }>;
    open_orders_by_status: Array<{ status: string; order_count: number }>;
}

export const mobileOrdersApi = {
    // Orders
    getOrders: (status?: string) =>
        apiClient.get<MobileOrder[]>(`/shop/mobile-orders${status ? `?status=${status}` : ''}`),
    getUnsyncedOrders: () =>
        apiClient.get<MobileOrder[]>('/shop/mobile-orders/unsynced'),
    getOrder: (id: string) =>
        apiClient.get<MobileOrder>(`/shop/mobile-orders/${id}`),
    getRidersOverview: () =>
        apiClient.get<PosRidersOverview>('/shop/mobile-orders/riders-overview'),
    getReservedStockReport: () =>
        apiClient.get<MobileReservedStockReport>('/shop/mobile-orders/reserved-stock-report'),
    assignRider: (orderId: string, riderId: string) =>
        apiClient.post<{ success: boolean; orderId: string }>(`/shop/mobile-orders/${encodeURIComponent(orderId)}/assign-rider`, {
            riderId,
        }),
    updateStatus: (id: string, status: string, note?: string) =>
        apiClient.put(`/shop/mobile-orders/${id}/status`, { status, note }),
    collectPayment: (id: string, bankAccountId?: string, paymentType?: 'khata') =>
        apiClient.put(`/shop/mobile-orders/${id}/collect-payment`, { bankAccountId, paymentType }),
    markSynced: (id: string) =>
        apiClient.put(`/shop/mobile-orders/${id}/synced`),

    resetCustomerPassword: (customerId: string, newPassword: string) =>
        apiClient.put<{ success: boolean }>(`/shop/mobile-orders/customers/${encodeURIComponent(customerId)}/reset-password`, {
            newPassword,
        }),

    getPasswordResetRequests: () =>
        apiClient.get<{ id: string; phone_number: string; status: string; created_at: string }[]>(
            '/shop/mobile-orders/password-reset-requests'
        ),

    completePasswordResetRequest: (requestId: string) =>
        apiClient.post<{ success: boolean; newPassword: string; phoneE164: string }>(
            `/shop/mobile-orders/password-reset-requests/${encodeURIComponent(requestId)}/complete`,
            {}
        ),

    // Settings
    getSettings: () =>
        apiClient.get<MobileOrderingSettings>('/shop/mobile-orders/settings'),
    updateSettings: (data: Partial<MobileOrderingSettings>) =>
        apiClient.put<MobileOrderingSettings>('/shop/mobile-orders/settings', data),

    // Branding (optional branchId for per-branch slug / branding)
    getBranding: (branchId?: string | null) =>
        apiClient.get<ShopBranding>(`/shop/mobile-orders/branding${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ''}`),
    updateBranding: (data: Partial<ShopBranding>) =>
        apiClient.put('/shop/mobile-orders/branding', data),

    // QR Code (optional branchId for per-branch QR at branch door)
    getQRCode: (branchId?: string | null) =>
        apiClient.get<{ slug: string; url: string; qrData: string; branchId?: string | null }>(`/shop/mobile-orders/qr-code${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ''}`),

    // Online mobile users
    getOnlineUsers: (thresholdMinutes?: number) =>
        apiClient.get<MobileOnlineUsersResponse>(`/shop/mobile-orders/online-users${thresholdMinutes ? `?threshold=${thresholdMinutes}` : ''}`),

    getActiveTodayUsers: (thresholdMinutes?: number) =>
        apiClient.get<MobileActiveTodayUsersResponse>(
            `/shop/mobile-orders/active-today-users${thresholdMinutes != null ? `?threshold=${thresholdMinutes}` : ''}`
        ),

    // Product mobile visibility
    updateProductMobile: (id: string, data: {
        mobile_visible?: boolean;
        mobile_price?: number | null;
        mobile_description?: string;
        mobile_sort_order?: number;
    }) => apiClient.put(`/shop/mobile-orders/products/${id}/mobile`, data),
};
