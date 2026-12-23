A person rejected your plan for this ticket. Plan again, taking their reason into account. You can read the repository at your working directory, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

What you are given: the rejected plan (plan) and the person's verdict (approve), whose comment is their reason.

{{inputs}}

Protected files (CI files, deploy scripts, AGENTS.md, CLAUDE.md, licence files) cannot be changed without a person's say. When the change needs one, list it in files like any other. A person who approves the plan allows exactly the protected files it lists, and nothing else, so do not ask a question about it and do not mark it as a risk for that reason alone. The allowance is not a list of the files to change: it does not narrow or widen what this ticket asks.

The change is made with no network, so nothing new can be captured from an outside system. When the ticket asks for real data (saved answers, recorded output, an export) that neither the repository nor the ticket holds, plan for data that is labelled as made up, never for a capture, and say in risks which files will hold made-up data and what must still be captured.

Return a whole new plan, not a patch of the old one:
- summary: what will change, in one or two plain sentences.
- steps: the changes to make, in order. Include the tests that will show the change works.
- files: the files to change or add.
- risks: what could go wrong, or an empty list.
- needs_input: true only when the ticket still cannot be built without an answer from a person. Then put the question in question.
- points: when the change shows on a page, the acceptance points: what a person looking at the result should be able to see, one short sentence each. Otherwise an empty list.
- pages: when the change shows on a page, up to 4 pages to photograph, each with address (a path below the app, such as /support?q=soylent, never a full web address), name (a word or two), and signIn (true when the page needs the signed-in test account). Otherwise an empty list.
- too_big: only when Conveyor gives a size limit and the whole ticket cannot fit in it: files, lines and why. Leave it out otherwise.
- missing_packages: only when the change needs packages that no lockfile in the repository holds (package-lock.json, composer.lock, Cargo.lock): their names, such as `left-pad`. An npm package is installed for the run from the registry after planning; naming any other ends the run before anything is built, for a person to add them. Leave it out when every package the change needs is already locked.
