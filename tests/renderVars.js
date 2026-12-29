/**
 * Tests for wflib/renderVars.js, which fills in the '{{name}}' variables of a
 * workflow file.
 * Self-contained: needs no installed dependencies.
 * Run with:  node tests/renderVars.js
 */
const { renderVars } = require('../wflib/renderVars.js');

// 'result' is the expected text, 'error' the text that the error must quote.
const vars = { f: 'k8sCommand', path: '/a/b', special: '$& $1 <&"\'> {{f}}', 'a.b-c_1': 'x', none: undefined };
const cases = [
    { name: 'every occurrence is replaced', text: '["{{f}}","{{f}}",{{f}}]', result: '["k8sCommand","k8sCommand",k8sCommand]' },
    { name: 'white space around the name', text: '{{ f }}{{\tf\n}}', result: 'k8sCommandk8sCommand' },
    { name: 'dot, dash, underscore and digit in a name', text: '{{a.b-c_1}}', result: 'x' },
    { name: 'a value with / is inserted unchanged', text: '"{{path}}"', result: '"/a/b"' },
    { name: 'special characters in a value are inserted unchanged', text: '{{special}}', result: vars.special },
    { name: 'a variable that is not set', text: '"{{missing}}"', result: '""' },
    { name: 'a variable given without a value', text: '"{{none}}"', result: '""' },
    { name: 'names that exist only on Object.prototype', text: '"{{constructor}}{{toString}}"', result: '""' },
    { name: 'a tag that is never closed', text: '{"a":"{{f","b":{"c":{"d":1}}}', error: '{{f"' },
    { name: 'nested braces of JSON', text: '{"a":{"b":{"c":1}}}', result: '{"a":{"b":{"c":1}}}' },
    { name: 'a brace that closes an object after a tag', text: '{"a":{"b":{{f}}}}', result: '{"a":{"b":k8sCommand}}' },
    { name: 'empty text', text: '', result: '' },
].concat(['{{#f}}', '{{^f}}', '{{/f}}', '{{> f}}', '{{! f}}', '{{=<% %>=}}', '{{&f}}', '{{{f}}}', '{{a b}}', '{{}}', '{{ }}',
    '{{path}', '{{! ${HOME} }}', '{{={% %}=}}']
    .map((tag) => ({ name: 'unsupported tag ' + tag, text: '{"a":"{{f}} ' + tag + '"}', error: tag })));

let failed = 0;
cases.forEach((c, i) => {
    let result, error;
    try { result = renderVars(c.text, vars); } catch (err) { error = err; }
    if (c.error ? error && error.message.includes(' ' + c.error) : result === c.result) {
        console.log('ok ' + (i + 1) + ' - ' + c.name);
    } else {
        failed++;
        console.log('not ok ' + (i + 1) + ' - ' + c.name);
        console.log('# expected: ' + (c.error ? 'an error that quotes ' + c.error : c.result) + '\n# actual: ' + (error || result));
    }
});
process.exit(failed ? 1 : 0);
