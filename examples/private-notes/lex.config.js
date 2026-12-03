import { defineLexiconConfig } from '@atcute/lex-cli';

// Record lexicons only: the space declaration in lexicons/spaces is published as it is.
export default defineLexiconConfig({
	generate: {
		files: ['lexicons/records/*.json'],
		outdir: 'src/lib/lexicons/'
	}
});
