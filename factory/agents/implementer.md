Make the change this ticket asks for, in the repository at your working directory.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

The approved plan:
{{plan.summary}}
Steps: {{plan.steps}}
Files: {{plan.files}}
Risks: {{plan.risks}}

Add or update tests for what you change. There is no network, so use only what is installed. The project's checks run after you finish and decide whether the change passes; do not weaken or remove a test to get one to pass. Do not commit; your files are committed for you.

Return:
- summary: what you changed and why, in one or two sentences a person reads first.
- tests_added: the tests you added, or an empty list.
- notes: anything a reviewer should know, or an empty list.
- pages: only when a page the plan named is wrong, such as an address that does not exist, the corrected list of up to 4 pages (address, name, signIn). Leave it out otherwise. You may correct pages, never the plan's acceptance points.
- too_big: only when Foundry gives a size limit and the whole ticket cannot fit in it: files, lines and why. Leave it out otherwise.
