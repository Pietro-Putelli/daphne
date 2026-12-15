Code review is where we share context, not where we catch typos. Formatting,
lint and type errors belong to CI.

## What the author does

- Keep the change small enough to review in thirty minutes.
- Explain why in the description. The diff already shows what.
- Run the checks locally and say which ones you ran.

## What the reviewer does

- Review within one working day, or say when you will.
- Separate blocking comments from suggestions. Prefix suggestions with "nit:".
- Approve when the change is correct and safe, even if you would have written
  it differently.

## When to ask for a second reviewer

Ask for a second reviewer when a change touches money movement, access
control, or a database migration that rewrites a large table.
