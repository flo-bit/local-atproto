import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	generate: {
		files: ['lexicons/personal/*.json'],
		outdir: 'src/lib/personal-lexicons/'
	}
});
