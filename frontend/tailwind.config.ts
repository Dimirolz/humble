import type { Config } from 'tailwindcss';

export default {
  content: ['./src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    container: {
      center: true,
      screens: {
        xl: '1128px',
      },
    },
    colors: {
      background: '#1A1B1C',
      primary: '#252629',
      accent3: '#9596FF',
      accent: '#0BAFE2',
      forBlurButtonsAndBlocks: 'rgba(58, 61, 64, 0.80)',
      tertiary: '#36383B',
      textColor: '#F9F9F9',
      button: '#52555A',
      textDark: '#B6B6B6',
      tertiaryDark: '#2C2E30',
      tertiaryLight: '#43454A',
      green: '#06D6A0',
      greenBg: '#06D6A00A',
      black33: '#393C3F',
      white10: 'rgba(249, 249, 249, 0.10)',
      brown: '#ADC178',
      red: '#BB402A',
      redBg: '#BB402A1A',
    },
    // TODO: add typography design tokens
    fontFamily: {
      // TODO: not sure about this list. I just copy it from somewhere
      sans: [
        'DM Sans',
        '-apple-system',
        'BlinkMacSystemFont',
        'Segoe UI',
        'Roboto',
        'Oxygen',
        'Ubuntu',
        'Cantarell',
        'Open Sans',
        'Helvetica Neue',
        'sans-serif',
      ],
    },
    extend: {},
  },
  plugins: [],
} satisfies Config;
