import sanitizeHtml from 'sanitize-html';

/**
 * Removes HTML tags and returns plain text: "Zainab & Ali" stays as typed.
 * Whatever shows the text escapes it (React, Handlebars `{{ }}`); encoding it here as well would store "&amp;".
 */
export function toPlainText(value: string): string {
  return sanitizeHtml(value, {
    allowedTags: [],
    allowedAttributes: {},
    // Keeps text such as "?a=1&copy=2" from being read as "©".
    parser: { decodeEntities: false },
  })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
