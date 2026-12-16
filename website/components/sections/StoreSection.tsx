import Link from 'next/link';
import { Clock, MapPin, Phone } from '@/components/icons';
import SectionHeading from '@/components/SectionHeading';
import StoreMap from '@/components/StoreMap';
import { siteConfig } from '@/lib/data';

type StoreSectionProps = {
  headingLevel?: 'h1' | 'h2';
  title?: string;
  description?: string;
  showContactLink?: boolean;
};

export default function StoreSection({
  headingLevel = 'h2',
  title = 'Visit OBO Stores',
  description = 'Find us at Kohsar Plaza on Main Boulevard. Call ahead to check if we have what you need.',
  showContactLink = true,
}: StoreSectionProps) {

  return (
    <section className="bg-slate-50 py-12 lg:py-16" aria-labelledby="store-heading">
      <div className="section-container">
        <div className="grid gap-8 lg:grid-cols-2 lg:items-center">
          <div className="lg:px-4">
            <SectionHeading
              level={headingLevel}
              id="store-heading"
              title={title}
              description={description}
              titleClassName="text-2xl font-bold text-text-dark sm:text-3xl"
              descriptionClassName="mt-3 text-sm leading-relaxed text-muted"
            />
            <ul className="mt-6 space-y-4">
              <li className="flex items-start gap-3">
                <MapPin className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
                <address className="not-italic font-semibold text-primary">
                  {siteConfig.address}
                  <br />
                  <span className="font-normal text-muted">{siteConfig.addressLine2}</span>
                </address>
              </li>
              <li className="flex items-start gap-3">
                <Clock className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
                <span className="text-muted">{siteConfig.hours}</span>
              </li>
              <li className="flex items-start gap-3">
                <Phone className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
                <a
                  href={`tel:${siteConfig.phone.replace(/\s/g, '')}`}
                  className="text-muted hover:text-primary"
                >
                  Call {siteConfig.phone}
                </a>
              </li>
            </ul>
            <a href={siteConfig.mapsUrl} className="mt-6 inline-block font-semibold text-cta underline">Get directions on Google Maps</a>
            {showContactLink && (
              <p className="mt-6 text-sm text-muted">
                <Link href="/contact" className="font-semibold text-primary hover:text-primary/80">
                  Contact OBO Stores for directions, hours, and order support
                </Link>
              </p>
            )}
          </div>

          <StoreMap />
        </div>
      </div>
    </section>
  );
}
