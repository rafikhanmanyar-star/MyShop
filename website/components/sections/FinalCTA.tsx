import { siteConfig } from '@/lib/data';

export default function FinalCTA() {
  return (
    <section className="bg-[#fff7e9] px-4 py-12 text-center">
      <h2 className="text-2xl font-bold">Ready to order?</h2>
      <a href={`tel:${siteConfig.phoneE164}`} className="mt-5 inline-block rounded-full bg-cta px-6 py-3 font-bold text-white hover:bg-red-800">
        Call {siteConfig.phone}
      </a>
    </section>
  );
}
