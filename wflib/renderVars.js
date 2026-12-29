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
// it. Any other tag, such as '{{#name}}' or '{{{name}}}', throws an error. A
// tag that is never closed, or has a brace within its text, is left as it is.
function renderVars(text, vars) {
    // The '\{' alternative matches triple braces, so that the error names the whole tag.
    return text.replace(/\{\{(\{[^{}]*\}?|[^{}]*)\}\}/g, (tag, name) => {
        name = name.trim();
        if (!/^[\w.-]+$/.test(name)) throw new Error("Unsupported tag " + tag + " in the workflow file");
        return Object.hasOwn(vars, name) ? vars[name] ?? "" : "";
    });
}

exports.renderVars = renderVars;
