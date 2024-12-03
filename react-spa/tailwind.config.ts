import type { Config } from 'tailwindcss'

export default {
  content: [
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    container: {
      center: true,
      screens: {
        xl: '1128px'
      }
    },
    extend: {},
  },
  plugins: [],
} satisfies Config