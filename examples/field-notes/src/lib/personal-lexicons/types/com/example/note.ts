import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';
import type {} from '@atcute/lexicons/ambient';

const _mainSchema = /*#__PURE__*/ v.record(
	/*#__PURE__*/ v.string(),
	/*#__PURE__*/ v.object(
		{
			"$type": /*#__PURE__*/ v.literal("com.example.note"),
			/**
			 * @accept application/json
			 * @maxSize 10485760
			 */
			"document": /*#__PURE__*/ v.optional(/*#__PURE__*/ v.constrain(
				/*#__PURE__*/ v.blob(),
				[
					/*#__PURE__*/ v.blobSize(10485760),
					/*#__PURE__*/ v.blobAccept(["application/json"])
				]
			)),
			/**
			 * @accept image/*
			 * @maxSize 10485760
			 */
			"image": /*#__PURE__*/ v.optional(/*#__PURE__*/ v.constrain(
				/*#__PURE__*/ v.blob(),
				[
					/*#__PURE__*/ v.blobSize(10485760),
					/*#__PURE__*/ v.blobAccept(["image/*"])
				]
			)),
			"text": /*#__PURE__*/ v.string(),
			/**
			 * @maxLength 300
			 */
			"title": /*#__PURE__*/ v.constrain(
				/*#__PURE__*/ v.string(),
				[/*#__PURE__*/ v.stringLength(0, 300)]
			),
		}
	)
);
type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}
export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
declare module '@atcute/lexicons/ambient' {
	interface Records {
		"com.example.note": mainSchema;
	}
}
