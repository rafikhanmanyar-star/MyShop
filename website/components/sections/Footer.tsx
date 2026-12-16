import Link from 'next/link';
import { footerPolicyLinks, siteConfig } from '@/lib/data';

export default function Footer() {
  return (
    <footer className="bg-[#141f37] py-10 text-sm text-slate-200">
      <div className="section-container flex flex-wrap items-center justify-between gap-7">
        <div>
          <Link href="/" className="text-lg font-bold text-white">{siteConfig.name}</Link>
          <p className="my-2">{siteConfig.address}, Islamabad</p>
          <a className="underline" href={`tel:${siteConfig.phoneE164}`}>{siteConfig.phone}</a>
        </div>
        <nav aria-label="Store information" className="flex flex-wrap gap-x-5 gap-y-4">
          {footerPolicyLinks.map(link => (
            <Link className="hover:underline" key={link.href} href={link.href}>{link.label}</Link>
          ))}
          <Link href="/contact" className="hover:underline">Contact</Link>
        </nav>
      </div>
    </footer>
  );
}
