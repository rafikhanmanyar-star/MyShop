import {hybrid,riderScope} from '../lib/hybrid';
import { useQuery } from '@tanstack/react-query';
import { riderApi } from '../api';
import { formatPkr } from '../utils/deliveryStatus';
import { useRiderWork } from '../context/RiderWorkContext';

export default function CashScreen() {
  const { deliveryFeedRevision } = useRiderWork();
  const { data, isLoading } = useQuery({
    queryKey: ['rider-cash', riderScope(), deliveryFeedRevision],
    networkMode:hybrid()?'always':'online',
    queryFn: () => riderApi.getCashSummary(),
  });

  return (
    <div className="r-page">
      <h2 style={{ margin: '0 0 16px', fontSize: 22, fontWeight: 800 }}>Cash collection</h2>
      <div className="r-stat-grid">
        <div className="r-stat-card">
          <div className="r-stat-card__label">Pending COD</div>
          <div className="r-stat-card__value">{formatPkr(data?.cod_pending ?? 0)}</div>
        </div>
        <div className="r-stat-card">
          <div className="r-stat-card__label">Collected today</div>
          <div className="r-stat-card__value">{formatPkr(data?.cod_collected_today ?? 0)}</div>
        </div>
      </div>
      <p style={{ fontSize: 14, color: 'var(--r-muted)' }}>
        Hand over collected cash to dispatch at end of shift. Partial collections are recorded per order.
      </p>
      {isLoading ? <div className="r-skeleton" style={{ height: 80 }} /> : null}
      {(data?.orders ?? []).map((o) => (
        <div key={o.order_id} className="r-card" style={{ marginBottom: 10 }}>
          <strong>#{o.order_number}</strong>
          {hybrid()?<div style={{fontVariantNumeric:'tabular-nums',lineHeight:1.65}}>
            <p>{o.status}</p>
            <dl style={{display:'grid',gridTemplateColumns:'1fr auto',gap:6,margin:0}}>
              <dt>Order value</dt><dd style={{margin:0,textAlign:'right'}}>{formatPkr(o.expected)}</dd>
              {o.collected!=null&&<><dt>Collected</dt><dd style={{margin:0,textAlign:'right'}}>{formatPkr(o.collected)}</dd></>}
              {o.handed!=null&&<><dt>Handed over</dt><dd style={{margin:0,textAlign:'right'}}>{formatPkr(o.handed)}</dd>
              <dt><b>With rider</b></dt><dd style={{margin:0,textAlign:'right',fontWeight:800}}>{formatPkr(o.outstanding??0)}</dd></>}
            </dl>
            {o.handed!=null&&o.collected!=null&&o.collected>0&&<strong>{o.outstanding?(o.handed?'Partially handed over':'Handover pending'):'Settled'}</strong>}
            {!!o.difference&&<p>Difference {formatPkr(o.difference)} for review</p>}
          </div>:<div style={{ fontSize: 14, color: 'var(--r-muted)', marginTop: 4 }}>
            {o.status} · {hybrid() ? 'Order value' : 'Expected'} {formatPkr(o.expected)}
            {o.collected != null ? ` · Collected ${formatPkr(o.collected)}` : ''}
            {o.handed!=null && <> · Handed over {formatPkr(o.handed)} · With rider {formatPkr(o.outstanding??0)}</>}
            {!!o.difference && <> · Difference {formatPkr(o.difference)} for review</>}
          </div>}
        </div>
      ))}
    </div>
  );
}
