import {catalogue} from '../services/bridge';
import {hybrid,canPlaceVoice} from '../services/channel';
import {hybridAmount} from '../../../server/shared/hybridAmount';
import { useState, useEffect } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import CachedImage from '../components/CachedImage';
import VoiceOrderForm from '../components/VoiceOrderForm';
import { useOnline } from '../hooks/useOnline';

type OrderMode = 'cart' | 'voice';


function OrderModeTabs({ mode, onChange }: { mode: OrderMode; onChange: (m: OrderMode) => void }) {
    return (
        <div className="order-mode-tabs">
            <button
                type="button"
                className={`order-mode-tab ${mode === 'cart' ? 'order-mode-tab--active' : ''}`}
                onClick={() => onChange('cart')}
            >
                <span className="order-mode-tab__icon" aria-hidden>🛒</span>
                <span>Cart order</span>
            </button>
            <button
                type="button"
                className={`order-mode-tab ${mode === 'voice' ? 'order-mode-tab--active' : ''}`}
                onClick={() => onChange('voice')}
            >
                <span className="order-mode-tab__icon" aria-hidden>🎤</span>
                <span>Voice order</span>
            </button>
        </div>
    );
}

export default function Cart() {
    const { shopSlug } = useParams();
    const navigate = useNavigate();
    const location = useLocation();
    const { state, dispatch, cartTotal, cartTax, cartCount } = useApp();
    const online = useOnline();
    const minimum = Number(state.settings?.minimum_order_amount) || 0;
    const belowMinimum = minimum > 0 && cartTotal < minimum;
    // Older drafts lack a unit. Only use labels from the identical published revision.
    const [units, setUnits] = useState<Record<string,string>>({});
    const needsUnits = state.cart.some(item => item.hybridQuote && !item.hybridQuote.unit);
    useEffect(() => {
        if (!needsUnits || !online || !shopSlug || !hybrid(shopSlug)) return;
        let cancelled = false;
        catalogue(shopSlug).then(({products}) => {
            if (!cancelled) setUnits(Object.fromEntries(products.map(p => [shopSlug+':'+p.id+':'+p.revision, p.unit])));
        }).catch(() => { /* A draft stays usable offline. */ });
        return () => { cancelled = true; };
    }, [shopSlug, needsUnits, online]);
    const [searchParams] = useSearchParams();
    const allowVoice=canPlaceVoice(state.settings?.voice_ordering_enabled,shopSlug);
    const modeFromUrl = allowVoice&&searchParams.get('mode') === 'voice' ? 'voice' : 'cart';
    const [orderMode, setOrderMode] = useState<OrderMode>(modeFromUrl);

    useEffect(() => {
        try {
            const stored = sessionStorage.getItem('myshop_cart_order_mode');
            if (allowVoice && stored === 'voice') {
                setOrderMode('voice');
                sessionStorage.removeItem('myshop_cart_order_mode');
            }
        } catch { /* ignore */ }
    }, []);


    const formatPrice = (p: number | string | null | undefined) => {
        if (p === null || p === undefined) return 'Rs. 0';
        const num = typeof p === 'string' ? parseFloat(p) : p;
        return `Rs. ${isNaN(num) ? '0' : num.toLocaleString()}`;
    };

    const deliveryFee = state.settings?.delivery_fee || 0;
    const freeAbove = state.settings?.free_delivery_above;
    const actualDelivery = freeAbove && cartTotal >= freeAbove ? 0 : deliveryFee;
    const tax = cartTax;
    const grandTotal = cartTotal + tax + actualDelivery;

    const handleCheckout = () => {
        if (belowMinimum) {
            return;
        }
        if (!state.isLoggedIn) {
            navigate(`/${shopSlug}/login?redirect=checkout`);
        } else {
            navigate(`/${shopSlug}/checkout`);
        }
    };

    const handleRemoveFromCart = (productId: string) => {
        dispatch({ type: 'REMOVE_FROM_CART', productId });
    };

    const openProductDetail = (productId: string) => {
        if (!shopSlug) return;
        navigate(`/${shopSlug}/products/${productId}`, { state: { from: location.pathname } });
    };

    const openOfferDetail = (offerId: string) => {
        if (!shopSlug) return;
        navigate(`/${shopSlug}/offers/${offerId}`);
    };

    const minutes = state.settings?.estimated_delivery_minutes;
    const etaLine = minutes ? '~'+minutes+' min' : null;

    const isEmpty = state.cart.length === 0 && state.offerBundles.length === 0;

    if (allowVoice && orderMode === 'voice') {
        return (
            <div className="page page--cart slide-up">
                <div className="page-header">
                    <h1>Order</h1>
                    <p className="cart-page-subtitle">
                        Record what you need — no need to add items to cart
                    </p>
                </div>
                {allowVoice&&<OrderModeTabs mode={orderMode} onChange={setOrderMode} />}
                <div className="cart-panel cart-panel--padded">
                    <VoiceOrderForm compact requireLogin onSwitchToCart={() => setOrderMode('cart')} />
                </div>
            </div>
        );
    }

    if (isEmpty) {
        return (
            <div className="page page--cart fade-in">
                <div className="page-header">
                    <h1>Order</h1>
                </div>
                {allowVoice&&<OrderModeTabs mode={orderMode} onChange={setOrderMode} />}
                <div className="empty-state">
                    <svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="8" cy="21" r="1" /><circle cx="19" cy="21" r="1" /><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" /></svg>
                    <h3>Your cart is empty</h3>
                    <p>Add products to cart{allowVoice?', or place a voice order below':''}</p>
                    <button type="button" className="btn btn-primary" onClick={() => navigate(`/${shopSlug}/products`)}>
                        Browse products
                    </button>
                </div>
                {allowVoice&&<div className="cart-voice-hint">
                    <p className="cart-voice-hint__title">Prefer voice?</p>
                    <p className="cart-voice-hint__text">
                        Tap Voice order above to record your list like a WhatsApp message.
                    </p>
                    <button type="button" className="btn btn-primary btn-full" onClick={() => setOrderMode('voice')}>
                        🎤 Place voice order
                    </button>
                </div>}
            </div>
        );
    }

    return (
        <div className="page page--cart slide-up">
            <div className="page-header">
                <h1>Order</h1>
            </div>
            {allowVoice&&<OrderModeTabs mode={orderMode} onChange={setOrderMode} />}

            <div className="cart-panel">
                <div className="cart-panel__header">
                    <h2 className="cart-panel__title">
                        Cart ({cartCount})
                    </h2>
                    {etaLine && (
                        <div
                            className="cart-panel__eta"
                            title="Typical delivery time set by the shop"
                        >
                            <svg
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                aria-hidden
                            >
                                <circle cx="12" cy="12" r="9" />
                                <path d="M12 7v5l3 2" />
                            </svg>
                            <span>Est. {etaLine}</span>
                        </div>
                    )}
                </div>
                <div className="cart-panel__items">
                {state.offerBundles.map(o => {
                    const line = o.hybridQuote ? hybridAmount(o.hybridQuote,o.quantity).amount/100 : (o.merchandisePerBundle + o.taxPerBundle) * o.quantity;
                    return (
                        <div
                            key={o.offerId}
                            className="cart-item cart-item--navigable cart-item--offer"
                            onClick={() => openOfferDetail(o.offerId)}
                        >
                            <div className="item-image item-image--offer">
                                %
                            </div>
                            <div className="item-details">
                                <div className="item-name">{o.title}</div>
                                <div className="cart-item__offer-badge">
                                    Offer applied · {o.discountBadge}
                                </div>
                                <div className="item-price">{formatPrice(line)}</div>
                                <button
                                    type="button"
                                    className="cart-item-remove"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        dispatch({ type: 'REMOVE_OFFER_BUNDLE', offerId: o.offerId });
                                    }}
                                >
                                    Remove
                                </button>
                            </div>
                            <div className="qty-controls" onClick={(e) => e.stopPropagation()}>
                                <button
                                    type="button"
                                    onClick={() => o.quantity === 1
                                        ? dispatch({ type: 'REMOVE_OFFER_BUNDLE', offerId: o.offerId })
                                        : dispatch({ type: 'UPDATE_OFFER_QTY', offerId: o.offerId, quantity: o.quantity - 1 })
                                    }
                                >
                                    {o.quantity === 1 ? '🗑' : '−'}
                                </button>
                                <span>{o.quantity}</span>
                                <button
                                    type="button"
                                    onClick={() => dispatch({ type: 'UPDATE_OFFER_QTY', offerId: o.offerId, quantity: o.quantity + 1 })}
                                >+</button>
                            </div>
                        </div>
                    );
                })}
                {state.cart.map(item => (
                    <div
                        key={item.productId}
                        className="cart-item cart-item--navigable"
                        onClick={() => openProductDetail(item.productId)}
                    >
                        <div className="item-image">
                            <CachedImage
                                path={item.image_url}
                                alt={item.name}
                                style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'var(--radius)' }}
                            />
                        </div>
                        <div className="item-details">
                            <div className="item-name" title={item.name}>{item.name}</div>
                            <small>{item.quantity} × {formatPrice(item.price)} / {item.hybridQuote?.unit || units[shopSlug+':'+item.productId+':'+item.hybridQuote?.revision] || 'unit'}</small>
                            <div className="item-price">{formatPrice(item.price * item.quantity)}</div>
                            <button
                                type="button"
                                className="cart-item-remove"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleRemoveFromCart(item.productId);
                                }}
                                aria-label={`Remove ${item.name} from cart`}
                            >
                                Remove
                            </button>
                        </div>
                        <div className="qty-controls" onClick={(e) => e.stopPropagation()}>
                            <button
                                type="button"
                                onClick={() => item.quantity <= (Number(item.hybridQuote?.increment)||1)
                                    ? handleRemoveFromCart(item.productId)
                                    : dispatch({ type: 'UPDATE_QTY', productId: item.productId, quantity: item.hybridQuote?Number((item.quantity-(Number(item.hybridQuote.increment)||1)).toFixed(2)):item.quantity-1 })
                                }
                                aria-label={item.quantity <= (Number(item.hybridQuote?.increment)||1) ? 'Remove from cart' : 'Decrease quantity'}
                            >
                                {item.quantity <= (Number(item.hybridQuote?.increment)||1) ? '🗑' : '−'}
                            </button>
                            <span>{item.quantity}</span>
                            <button
                                type="button"
                                onClick={() => dispatch({ type: 'UPDATE_QTY', productId: item.productId, quantity: item.hybridQuote?Number((item.quantity+(Number(item.hybridQuote.increment)||1)).toFixed(2)):item.quantity+1 })}
                                disabled={item.hybridQuote?Number((item.quantity+(Number(item.hybridQuote.increment)||1)).toFixed(2))>item.available_stock:item.quantity >= item.available_stock}
                                aria-label="Increase quantity"
                            >+</button>
                        </div>
                    </div>
                ))}
                </div>
            </div>

            <div className="cart-panel cart-summary-panel">
                <div className="summary-row">
                    <span>Subtotal</span>
                    <span>{formatPrice(Math.round(cartTotal * 100) / 100)}</span>
                </div>
                {tax > 0 && (
                    <div className="summary-row">
                        <span>Tax</span>
                        <span>{formatPrice(Math.round(tax * 100) / 100)}</span>
                    </div>
                )}
                <div className="summary-row">
                    <span>Delivery</span>
                    <span>
                        {actualDelivery === 0
                            ? <span className="summary-row__free">FREE</span>
                            : formatPrice(actualDelivery)
                        }
                    </span>
                </div>
                <div className="summary-row total">
                    <span>Total</span>
                    <span>{formatPrice(Math.round(grandTotal * 100) / 100)}</span>
                </div>
            </div>

            {belowMinimum && (
                <p className="cart-minimum-notice">
                    Minimum order: {formatPrice(minimum)}
                </p>
            )}

            <button
                className="btn btn-primary btn-full cart-checkout-btn"
                onClick={handleCheckout}
                disabled={belowMinimum}
            >
                Proceed to Checkout — {formatPrice(Math.round(grandTotal * 100) / 100)}
            </button>
        </div>
    );
}
