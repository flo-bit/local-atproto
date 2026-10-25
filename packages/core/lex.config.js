import { defineLexiconConfig } from '@atcute/lex-cli';

// A real codegen fixture also serves as the minimal personal-data schema example.
export default defineLexiconConfig({
	generate: {
		files: ['tests/fixtures/lexicons/*.json'],
		outdir: 'tests/fixtures/generated/'
	}
});
