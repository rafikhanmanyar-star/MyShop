import { Clock, MapPin, Phone } from '@/components/icons';
import { siteConfig } from '@/lib/data';

export default function Hero() {
  return (
    <section className="overflow-hidden bg-[#fff7e9]">
      <div className="section-container grid items-center gap-5 py-9 sm:py-12 md:grid-cols-2 lg:py-16">
        <div className="text-center md:text-left">
          <p className="flex items-center justify-center gap-2 text-sm font-bold uppercase tracking-widest text-cta md:justify-start">
            <MapPin className="h-5 w-5" aria-hidden /> B-17, Islamabad
          </p>
          <h1 className="mt-5 text-[2.6rem] font-extrabold leading-[1.04] tracking-[-0.055em] sm:text-6xl md:text-5xl lg:text-7xl">
            Your groceries,<br /><span className="text-cta">one call away.</span>
          </h1>
          <p className="mx-auto mt-5 max-w-md text-base leading-relaxed text-slate-700 md:mx-0 lg:text-lg">
            Need milk for chai or supplies for the week? Call OBO Stores with your list or visit us at Kohsar Plaza on Main Boulevard.
          </p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-5 md:justify-start">
            <a className="inline-flex items-center gap-3 rounded-full bg-cta px-6 py-4 font-bold text-white shadow-lg hover:bg-red-800" href={`tel:${siteConfig.phoneE164}`}>
              <Phone className="h-5 w-5" aria-hidden /> {siteConfig.phone}
            </a>
            <a href={siteConfig.mapsUrl} className="font-semibold underline underline-offset-4 hover:text-cta">Get directions</a>
          </div>
          <p className="mt-6 flex items-center justify-center gap-2 text-sm text-slate-700 md:justify-start">
            <Clock className="h-4 w-4" aria-hidden />{siteConfig.hours}
          </p>
        </div>
        <img src="/images/grocery-basket.svg" alt="" width="600" height="480" className="mx-auto w-full max-w-[310px] md:max-w-none" />
      </div>
    </section>
  );
}
