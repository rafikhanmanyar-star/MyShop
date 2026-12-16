import { siteConfig } from '@/lib/data';

export default function PromoBar() {
  return (
    <div className="bg-cta px-2 py-2 text-center text-xs font-medium text-white sm:text-sm">
      Online ordering is paused.{' '}
      <a className="font-bold underline underline-offset-2" href={`tel:${siteConfig.phoneE164}`}>
        Call {siteConfig.phone}
      </a>
    </div>
  );
}
