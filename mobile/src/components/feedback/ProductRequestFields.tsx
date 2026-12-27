import { useState } from 'react'
import { useParams } from 'react-router-dom'
import { publicApi } from '../../api'
type ProductRequest = {
    quantity:string; unit:string; pack:string;
    productName: string;
    brand: string;
    category: string;
    notes: string;
    barcode: string;
};

type Props = {
    value: ProductRequest;
    onChange: (v: ProductRequest) => void;
    categories?: string[];
};

export default function ProductRequestFields({ value, onChange, categories = [] }: Props) {
    const {shopSlug} = useParams()
    const [suggestion,setSuggestion] = useState({code:'',name:''})
    async function lookup() {
        const code = value.barcode.trim()
        if(!shopSlug || !code) return
        try {
            const rows = (await publicApi.getProducts(shopSlug,{search:code})).items
            const found = rows.filter((r:any)=>[r.barcode,r.sku].includes(code))
            setSuggestion({code,name:found.length===1 ? found[0].name : ''})
        } catch { setSuggestion({code,name:''}) }
    }
    return (
        <div className="fb-card fb-product-req">
            <h3 className="fb-card__title">Product recommendation</h3>
            <label className="fb-field">
                <span>Product name *</span>
                <input
                    type="text"
                    value={value.productName}
                    onChange={(e) => onChange({ ...value, productName: e.target.value })}
                    placeholder="e.g. Organic almond milk"
                    maxLength={200}
                />
            </label>
            <div className="fb-field-row">
                <label className="fb-field">
                    <span>Brand</span>
                    <input
                        type="text"
                        value={value.brand}
                        onChange={(e) => onChange({ ...value, brand: e.target.value })}
                        placeholder="Optional"
                        maxLength={120}
                    />
                </label>
                <label className="fb-field">
                    <span>Category</span>
                    {categories.length ? (
                        <select value={value.category} onChange={(e) => onChange({ ...value, category: e.target.value })}>
                            <option value="">Select</option>
                            {categories.map((c) => (
                                <option key={c} value={c}>{c}</option>
                            ))}
                        </select>
                    ) : (
                        <input
                            type="text"
                            value={value.category}
                            onChange={(e) => onChange({ ...value, category: e.target.value })}
                            placeholder="Optional"
                            maxLength={120}
                        />
                    )}
                </label>
            </div>
            <label className="fb-field">
                <span>Notes</span>
                <input
                    type="text"
                    value={value.notes}
                    onChange={(e) => onChange({ ...value, notes: e.target.value })}
                    placeholder="Size, flavor, etc."
                    maxLength={500}
                />
            </label>
            <label className="fb-field">
                <span>Size or pack description</span>
                <input value={value.pack} maxLength={120} onChange={e=>onChange({...value,pack:e.target.value})} placeholder="e.g. 250 g box" />
            </label>
            <label className="fb-field"><span>Quantity (optional)</span>
                <input inputMode="decimal" value={value.quantity} onChange={e=>onChange({...value,quantity:e.target.value})} />
            </label>
            <label className="fb-field"><span>Unit for quantity</span>
                <select value={value.unit} onChange={e=>onChange({...value,unit:e.target.value})}>
                    <option value="">Unspecified</option>
                    {['pack','piece','kg','g','L','ml'].map(u=><option key={u}>{u}</option>)}
                </select>
            </label>
            <label className="fb-field">
                <span>Barcode (optional)</span>
                <input
                    type="text"
                    inputMode="numeric"
                    value={value.barcode} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();void lookup()}}}
                    onChange={(e) => onChange({ ...value, barcode: e.target.value })}
                    placeholder="Scan or enter barcode"
                    maxLength={64}
                />
            </label>
            <button type="button" onClick={lookup} disabled={!value.barcode.trim()}>Look up code</button>
            {suggestion.code && suggestion.code===value.barcode.trim() && (suggestion.name
              ? <button type="button" onClick={()=>onChange({...value,productName:suggestion.name})}>Use {suggestion.name}</button>
              : <span>No exact match available. Enter the product manually.</span>)}
        </div>
    );
}
