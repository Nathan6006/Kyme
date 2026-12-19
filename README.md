<img src="brand/kyme-readme.svg" alt="kyme" height="84">

# kyme

An accountability tracker to stay locked in, quantitatively. Score your free time as signal or noise, 
and then see your signal-to-noise ratio. Add friends to compare productivity and push each other to be better. 
Also plan your tasks, see your history, and track your performance over time. 

Live at **https://usekyme.pages.dev**

## Claude connector

`mcp/` is an MCP server (a Cloudflare Worker) that lets Claude, or any MCP
client, read your scored days and task list and add, edit and complete tasks.
Add its `/mcp` URL in Claude under Settings › Connectors › Add custom
connector, then sign in with your kyme account. `shared/store.js` is the
storage code it shares with the app's API.

Deploy it with `cd mcp && npm install && npx wrangler deploy`.

## Brand

`brand/` holds the logo masters (Daybreak D21B, Pine) and the palette.
