import { twMerge } from 'tailwind-merge';

import { clsx, type ClassValue } from 'clsx';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// An amount in its own currency, e.g. "€1,000.00".
export const inCurrency = (value: number, currency: string) => new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(value);
