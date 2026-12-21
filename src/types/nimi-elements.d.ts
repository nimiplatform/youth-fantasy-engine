import type { DetailedHTMLProps, HTMLAttributes } from 'react'
import type { NimiModelPillIntrinsicProps, NimiShellIntrinsicProps } from '@nimiplatform/app-shell'

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'nimi-shell': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiShellIntrinsicProps
      'nimi-model-pill': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & NimiModelPillIntrinsicProps & {
        'slot-id': 'writing' | 'review' | 'planning' | 'embedding'
      }
    }
  }
}

export {}
