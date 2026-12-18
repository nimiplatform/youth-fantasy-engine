import type { DetailedHTMLProps, HTMLAttributes } from 'react'

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'nimi-shell': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        'app-id'?: string
        'access-mode'?: 'auth-required' | 'guest-preview'
        'surface-tone'?: 'light' | 'dark' | 'auto'
      }
      'nimi-model-pill': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        'slot-id': 'writing' | 'review' | 'planning' | 'embedding'
      }
    }
  }
}

export {}
