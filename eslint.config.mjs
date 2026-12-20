import prettier from 'eslint-config-prettier'

export default [
	{ ignores: ['_site/**'] },
	prettier,
	{
		languageOptions: { ecmaVersion: 2021, sourceType: 'module' },
		rules: {
			quotes: ['error', 'single', { avoidEscape: false, allowTemplateLiterals: true }],
		},
	},
]
