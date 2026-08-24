import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant = 'primary' | 'ghost' | 'danger-ghost'

const BASE = 'inline-flex items-center justify-center rounded-full px-3.5 py-1.5 text-xs font-bold transition-colors disabled:cursor-default disabled:opacity-40'
const VARIANT_CLS: Record<ButtonVariant, string> = {
  primary: 'bg-linear-to-r from-accent to-accent-2 text-white hover:brightness-105',
  ghost: 'border border-line bg-surface text-ink-soft backdrop-blur-lg hover:border-accent hover:text-ink',
  'danger-ghost': 'border border-line bg-surface text-bad backdrop-blur-lg hover:border-bad',
}

// Same class set for both real <button>s and link-styled elements (e.g. react-router <Link>) —
// use buttonClasses() directly when the element can't be a <button>.
export function buttonClasses(variant: ButtonVariant = 'ghost', className = ''): string {
  return `${BASE} ${VARIANT_CLS[variant]} ${className}`
}

export default function Button({
  variant = 'ghost', className = '', ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return <button {...props} className={buttonClasses(variant, className)} />
}
