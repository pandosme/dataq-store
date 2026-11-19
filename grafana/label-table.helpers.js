// Business Text helpers for the "Objects per label" table.
// `sum` adds up one column over all rows (the footer).
context.handlebars.registerHelper('sum', (rows, key) =>
  (rows || []).reduce((total, row) => total + (Number(row[key]) || 0), 0));
