// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
	vite: {
		vue: {
			isProduction: false,
			script: {
				defineModel: true,
				propsDestructure: true,
			},
		},
	},
	app: {
		head: {
			bodyAttrs: {
				class: 'bg-light-primary dark:bg-black',
			},
		},
	},
	devtools: { enabled: true },
	ssr: false,
	spaLoadingTemplate: false,
	css: ['~/assets/css/main.css'],
	modules: [
		'@nuxt/ui',
		'@pinia/nuxt',
		'@pinia-plugin-persistedstate/nuxt',
		'@nuxt/eslint',
	],
	eslint: {
		config: {
			stylistic: {
				indent: 'tab',
				semi: false,
				commaDangle: 'never'
			},
		},
	},
	postcss: {
		plugins: {
			tailwindcss: {},
			autoprefixer: {},
		},
	},
})