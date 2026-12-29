// renderVars.js
// Fills in the '{{name}}' variables of a workflow file. wflib/index.js calls
// it on the text of the file before parsing the text as JSON.
//
// This module requires nothing, so tests can load it without npm packages.

// Function renderVars
//
// Inputs:
// - 'text': the text of the workflow file
// - 'vars': the variables, an object { name: value }, as returned by
//   utils/readvars.js
//
// Returns the text with each '{{name}}' replaced by the variable's value,
// inserted as it is, or by an empty string if the variable is not set. A name
// consists of the characters A-Z a-z 0-9 _ . - and may have white space around
// it. Any other '{{' in the text, such as in '{{#name}}', '{{{name}}}' or
// '{{name}', throws an error that quotes the 30 characters from there on.
function renderVars(text, vars) {
    // The optional group leaves 'name' undefined for a '{{' that starts no variable.
    return text.replace(/\{\{(?:\s*([\w.-]+)\s*\}\})?/g, (tag, name, offset) => {
        if (name === undefined) {
            throw new Error("Unsupported or unclosed tag in the workflow file: " + text.slice(offset, offset + 30));
        }
        return Object.hasOwn(vars, name) ? vars[name] ?? "" : "";
    });
}

exports.renderVars = renderVars;
