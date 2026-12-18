import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLE_SURVEY, SurveyQuestion, coerceAnswer, redactAnswers, validateAnswer, validateSpec, choicesOf } from '../src/survey';

test('survey: sample is valid, broken specs are rejected with reasons', () => {
  assert.deepEqual(validateSpec(SAMPLE_SURVEY).errors, []);
  assert.match(validateSpec({}).errors[0], /"spec" list/);
  const bad = validateSpec({
    spec: [
      { question_name: 'A', variable: '1x', type: 'text' },
      { question_name: 'B', variable: 'v', type: 'multiplechoice' },
      { question_name: 'C', variable: 'v', type: 'nope' },
      { question_name: 'D', variable: 'd', type: 'multiplechoice', choices: ['a'], default: 'z' },
      { question_name: 'E', variable: 'e', type: 'integer', min: 5, max: 1 },
    ],
  }).errors.join(' | ');
  for (const re of [/valid variable name/, /needs choices/, /used twice/, /type must be/, /"z" is not one of the choices/, /min is greater/]) assert.match(bad, re);
});

test('survey: answers validated like the controller', () => {
  const text: SurveyQuestion = { question_name: 'Name', variable: 'n', type: 'text', required: true, min: 2, max: 5 };
  assert.match(validateAnswer(text, '')!, /required/);
  assert.match(validateAnswer(text, 'a')!, /at least 2/);
  assert.match(validateAnswer(text, 'abcdef')!, /at most 5/);
  assert.equal(validateAnswer(text, 'abc'), undefined);
  assert.equal(validateAnswer({ ...text, required: false }, ''), undefined);
  const int: SurveyQuestion = { question_name: 'N', variable: 'i', type: 'integer', min: 1, max: 3 };
  assert.match(validateAnswer(int, '2.5')!, /whole number/);
  assert.match(validateAnswer(int, '4')!, /at most 3/);
  assert.equal(validateAnswer(int, '3'), undefined);
  assert.equal(coerceAnswer(int, '3'), 3);
  assert.equal(coerceAnswer({ ...int, type: 'float' }, '2.5'), 2.5);
  assert.equal(validateAnswer({ ...int, type: 'float' }, '1e0'), undefined);
  const multi: SurveyQuestion = { question_name: 'M', variable: 'm', type: 'multiselect', required: true, choices: 'a\nb\nc' };
  assert.deepEqual(choicesOf(multi), ['a', 'b', 'c']);
  assert.match(validateAnswer(multi, [])!, /required/);
  assert.match(validateAnswer(multi, ['a', 'x'])!, /choices/);
  assert.deepEqual(coerceAnswer(multi, ['a', 'c']), ['a', 'c']);
});

test('survey: password answers are $encrypted$ in history and notifications', () => {
  const spec = { name: 's', spec: [{ question_name: 'P', variable: 'pw', type: 'password' as const }, { question_name: 'T', variable: 't', type: 'text' as const }] };
  assert.deepEqual(redactAnswers(spec, { pw: 'hunter2', t: 'x', other: 1 }), { pw: '$encrypted$', t: 'x', other: 1 });
  assert.deepEqual(redactAnswers(spec, { pw: '' }), { pw: '' });
});
