import { useEffect, useRef, useState } from 'react';
import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import iconUrl from 'leaflet/dist/images/marker-icon.png';
import iconRetinaUrl from 'leaflet/dist/images/marker-icon-2x.png';
import shadowUrl from 'leaflet/dist/images/marker-shadow.png';
import { validPoint } from '../../../server/shared/deliveryArea';

type Props = {
    open: boolean;
    initialLat?: number | null;
    initialLng?: number | null;
    branchLat?: number;
    branchLng?: number;
    onClose: () => void;
    onConfirm: (lat: number, lng: number) => void;
};

const icon = L.icon({
    iconUrl, iconRetinaUrl, shadowUrl,
    iconSize: [25, 41], iconAnchor: [12, 41], shadowSize: [41, 41],
});

export default function OsmMapPickerModal({ open, initialLat, initialLng, branchLat, branchLng, onClose, onConfirm }: Props) {
    const mapEl = useRef<HTMLDivElement>(null);
    const [latLng, setLatLng] = useState<L.LatLng | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [ready, setReady] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!open || !mapEl.current) return;
        const el = mapEl.current;
        let map: L.Map | undefined;
        let observer: ResizeObserver | undefined;
        let cancelled = false;
        let timeout: number | undefined;
        setReady(false);
        setLoadError(false);
        setLatLng(null);
        const fail = () => {
            if (cancelled) return;
            setReady(false);
            setLoadError(true);
        };
        try {
            const saved = validPoint(initialLat, initialLng) ? L.latLng(initialLat!, initialLng!) : null;
            const branch = validPoint(branchLat, branchLng) ? L.latLng(branchLat!, branchLng!) : null;
            map = L.map(el);
            const view = map;
            const center = saved ?? branch;
            if (center) view.setView(center, 15);
            else view.fitWorld();
            const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
                referrerPolicy: 'origin',
                maxZoom: 19,
            });
            tiles.on('loading', () => {
                if (cancelled) return;
                setReady(false);
                window.clearTimeout(timeout);
                timeout = window.setTimeout(fail, 15000);
            });
            tiles.on('load', () => {
                window.clearTimeout(timeout);
                if (cancelled) return;
                if (!el.querySelector('.leaflet-tile-loaded')) return fail();
                setReady(true);
            });
            tiles.addTo(view);
            let marker: L.Marker | undefined;
            const select = (point: L.LatLng) => {
                if (!validPoint(point.lat, point.lng)) { setLatLng(null); return; }
                if (marker) marker.setLatLng(point);
                else {
                    const pin = L.marker(point, { icon, draggable: true }).addTo(view);
                    pin.on('dragend', () => select(pin.getLatLng()));
                    marker = pin;
                }
                setLatLng(point);
            };
            // A branch is a starting view, never an assumed customer address.
            if (center) select(center);
            if (!saved) setLatLng(null);
            view.on('click', e => select(e.latlng));
            observer = new ResizeObserver(() => { if (!cancelled) view.invalidateSize(); });
            observer.observe(el);
        } catch {
            fail();
        }
        return () => {
            cancelled = true;
            window.clearTimeout(timeout);
            observer?.disconnect();
            map?.remove();
        };
    }, [open, initialLat, initialLng, branchLat, branchLng, attempt]);

    if (!open) return null;

    return (
        <div
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 1000,
                background: 'rgba(0,0,0,0.45)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 16,
            }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="osm-map-picker-title"
        >
            <div
                style={{
                    background: 'var(--bg, #fff)',
                    borderRadius: 'var(--radius-lg, 12px)',
                    maxWidth: 480,
                    width: '100%',
                    overflow: 'hidden',
                    border: '1px solid var(--border-light, #e5e7eb)',
                }}
            >
                <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border-light, #e5e7eb)' }}>
                    <h2 id="osm-map-picker-title" style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
                        Pin your delivery location
                    </h2>
                    <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-muted, #6b7280)' }}>
                        Drag the marker or tap the map. Street address can still be edited below.
                    </p>
                </div>
                {loadError ? (
                    <div role="alert" style={{ padding: 24 }}>
                        Map unavailable. Check your connection.
                        <button type="button" className="btn" onClick={() => setAttempt(n => n + 1)}>Retry map</button>
                    </div>
                ) : null}
                <div ref={mapEl} style={{ width: '100%', height: 280, zIndex: 0, display: loadError ? 'none' : 'block' }} />
                <div style={{ display: 'flex', gap: 8, padding: 12, justifyContent: 'flex-end' }}>
                    <button type="button" className="btn" onClick={onClose}>
                        Cancel
                    </button>
                    <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!ready || !latLng || loadError}
                        onClick={() => {
                            if (ready && !loadError && latLng && validPoint(latLng.lat, latLng.lng)) {
                                onConfirm(latLng.lat, latLng.lng);
                                onClose();
                            }
                        }}
                    >
                        Use this location
                    </button>
                </div>
            </div>
        </div>
    );
}
