import { siteConfig } from './data';

/** Per-page SEO titles, descriptions, and canonical paths */
export const pageMeta = {
  home: {
    path: '/',
    title: siteConfig.title,
    description: siteConfig.description,
    ogDescription: siteConfig.ogDescription,
  },
  features: {
    path: '/features',
    title: 'Groceries and household essentials | OBO Stores',
    description: 'Browse grocery categories and call our B-17 store to confirm prices and stock.',
  },
  utilities: {
    path: '/utilities',
    title: 'Grocery list | OBO Stores',
    description: 'Make a grocery list for your phone order or visit to OBO Stores in Islamabad.',
  },
  about: {
    path: '/about',
    title: 'About OBO Stores | B-17, Islamabad',
    description: 'Visit OBO Stores at Kohsar Plaza, Main Boulevard, B-17, Islamabad.',
  },
  contact: {
    path: '/contact',
    title: 'Contact OBO Stores | B-17, Islamabad',
    description: 'Call OBO Stores for grocery orders and support. Find our opening hours and directions to Kohsar Plaza.',
  },
  privacyPolicy: {
    path: '/privacy-policy',
    title: 'Privacy Policy | OBO Stores',
    description:
      'Privacy Policy for OBO Stores website, grocery app (PWA), and OBO Stores Android app on Google Play — data collection, Firebase, location, orders, and your rights.',
  },
  terms: {
    path: '/terms-and-conditions',
    title: 'Terms and Conditions | OBO Stores',
    description:
      'Terms and conditions for using the OBO Stores website, smart grocery PWA, delivery service, and in-store shopping at FMC B-17 Kohsar Plaza.',
  },
  returnPolicy: {
    path: '/return-policy',
    title: 'Return Policy | OBO Stores',
    description:
      'OBO Stores return policy for eligible grocery, dairy, frozen, and household products. Learn how to request returns in B-17 Islamabad.',
  },
  deleteAccount: {
    path: '/delete-account',
    title: 'Delete Account & Data | OBO Stores',
    description:
      'Request deletion of your OBO Stores app account and personal data. Official account deletion URL for Google Play.',
  },
} as const;

export type PageKey = keyof typeof pageMeta;

/** Public URLs included in sitemap.xml */
export const sitemapPaths = [
  '/',
  '/features',
  '/utilities',
  '/about',
  '/contact',
  '/privacy-policy',
  '/delete-account',
  '/terms-and-conditions',
  '/return-policy',
] as const;
