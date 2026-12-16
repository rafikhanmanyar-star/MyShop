import Link from 'next/link';
import { siteConfig } from '@/lib/data';

export default function HowItWorks() {
  return (
    <section id="order" className="section-container py-12 lg:py-16">
      <h2 className="text-3xl font-bold tracking-tight sm:text-4xl">How to order by phone</h2>
      <ol className="mt-7 grid gap-6 md:grid-cols-3">
        {[
          ['Make your list', <>Include your preferred brands, pack sizes and quantities. <Link className="font-semibold text-cta underline" href="/utilities">Make a list here</Link>.</>],
          ['Call the store', <>Read us your list at <a className="whitespace-nowrap font-semibold text-cta underline" href={`tel:${siteConfig.phoneE164}`}>{siteConfig.phone}</a>. We’ll check prices and availability.</>],
          ['Confirm your order', <>Agree on the total and collection time. For delivery, ask us to check your address and any charges.</>],
        ].map(([title, body], i) => (
          <li key={i} className="flex gap-4">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-red-50 font-bold text-cta">{i + 1}</span>
            <div>
              <h3 className="pt-1 text-lg font-bold">{title}</h3>
              <p className="mt-2 leading-relaxed text-slate-600">{body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
