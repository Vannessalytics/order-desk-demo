# Order Desk Sandbox

A working practice copy of the email order entry and shipping process, with an automation that runs the whole SOP end to end: from a customer PO arriving by email to a posted fulfillment, packing slip and tracking email.

It is built to show what automating the SOP looks like before anything touches a live system. All data is sample data.

## What is in it

| Screen | What it stands in for |
| --- | --- |
| **ERP** | Order Entry: After Market Sales Order list and form, Convert → Inventory Fulfillment or Sales Order Close-Out, Inventory Fulfillment list, Print or email (packing slip, email templates), Work orders, Print or email documents, Items, Customers |
| **Mail** | The order inbox: Inbox, Working, PO Completed, Sent. Reply with saved signatures, move to folder, search |
| **CRM** | Accounts and sub-accounts, Notes (customer UPS account, pick-ups), Quotes, Attachments |
| **Warehouse** | Printed orders with the warehouse, returned shipping paperwork, the carrier tracking list |
| **Desk** | The physical side, recorded so it can be checked: PO folder, printer, blue folder, held-orders list, notes to stock and purchasing |
| **SOP checks** | Scores every PO against the quality checks in the SOP |
| **Automation** | The bot, running Process 1 and Process 2 on the screens in a frame you can watch |

The ERP screens follow the live layout: entity badge, list screens with a filter box above every column (`%` + number to filter), record count, Convert menu, the order header panels (Customer, Bill to, Ship to, Payment terms, Shipping method, Attachment, Customer PO number), Shipping dates with Tracking number and Shipped date, and Entries with Quantity on hand.

It also behaves like the live system where that matters for automation:

- sessions time out after 30 minutes idle, and signing in needs a password and a 2-step code
- a fulfillment document number that is already used is refused (partial shipments use -1, -2)
- you can't fulfill more than is left on the order
- a customer site can't be found by searching its own name. Search the parent and step through its accounts
- Ship to defaults to the billing address
- some customers default to terms other than Net 30

## Run it

Needs Python 3.9+ and a browser. Nothing to install.

```
python server.py
```

Open http://127.0.0.1:8765. Any user and password work. The 2-step code is shown on the sign-in screen.

`python server.py --reset` (or **Reset data** in the Demo menu) puts the sample data back.

On the ERP screens the demo menu folds into a small **Demo ▸** tab at the bottom left, so the screens look like the live system. Open it to reach Mail, CRM, Warehouse, SOP checks and Automation.

## The automation

Open **Automation**, then:

1. **Run Process 1.** For each email in the Inbox:
   - screens out service requests (left for the service desk)
   - saves every PO first, named PO number + ship-to (handles several POs in one email, and POs written in the email body)
   - sends email 1 (confirmation with signature) and moves the email to Working
   - CRM: finds the account matching the ship-to, reads Notes, checks prices against the quote, attaches the PO
   - tanks and socks: creates the work order first
   - ERP: Add → finds the customer through the parent account → sets Ship to from the PO → Net 30 → Customer PO → quote reference → shipping method by SOP rules → attaches the PO → enters items with the old item number in the description, converts bottles to boxes, sets BC standard tax for BC and Quebec → Post
   - short stock: notifies stock and purchasing, copy to the blue folder
   - price does not match the quote: holds the order and emails the customer for a revised PO
   - otherwise prints page 1 for the warehouse
2. **Simulate warehouse shipping.** The human step between the two processes: the warehouse ships and returns the paperwork.
3. **Run Process 2.** For each returned paperwork:
   - matches the tracking list line by customer PO
   - filters the order with `%` + number → Convert → Inventory Fulfillment (never Close-Out)
   - sets quantities to what shipped, adds the freight surcharge line (901 / 902 / 903 by order range), pastes tracking and the shipped date → Post
   - Inventory Fulfillment list → Print or email: prints, and emails with template 23 where the customer default is email
   - files the paperwork in the blue folder
   - replies to the confirmation with carrier, tracking and ETA (email 2)
   - moves the emails to PO Completed once every PO in the email has shipped

Then open **SOP checks** to see the score.

The bot only uses the screens: it reads what is shown, types and clicks. It never writes to the data directly, so the same approach carries over to a browser automation tool driving the live screens.

When the bot meets the 2-step code it stops and waits for a person. That step is never automated.

## Taking it to the live system

There are two routes. Both need sign-off from whoever owns the ERP and the mailbox.

**1. Through the screens (what this sandbox demonstrates)**

A browser automation tool (Playwright, an RPA tool, or Claude in Chrome) drives the live screens with a normal user login.

- **Login:** each session needs the password and the 2-step code from a person. Idle sessions time out (admins set this; the live system allows as little as 10 minutes), so long runs have to handle sign-in again.
- **Screen changes:** releases can change the screens, and a bot that reads them breaks when they change. Keep the screen-reading parts in one place.
- **Permissions:** the bot acts as the signed-in user, with exactly their permissions, and everything it does is logged under their name.
- **Terms of use:** check the provider's terms of service and company IT policy on automated use of a user login before running it on live data.

**2. Through the API (the supported route)**

- **Licence:** needs the Web Services subscription and a developer licence. This gives the sender ID, which comes through the provider's Marketplace Partner programme.
- **Admin setup:** a company admin has to authorise the sender ID under Company → Security → Web Services authorizations.
- **API user:** a Web Services user with Order Entry permissions. Web Services users can only call the API; they can't sign in to the screens.
- **What it can do:** the Order Entry transaction API can create sales orders and convert them to fulfillments.

**What stays with people either way**

- handing printouts to the warehouse
- the warehouse picking and shipping
- the blue folder
- calls to the sales owner about prices
- portal logins for POs behind a customer portal
- anything the checks flag

The mail and CRM steps need API access or a mailbox connection approved by the account owner.

References:
[XML Web Services overview](https://developer.intacct.com/web-services/) ·
[Web Services FAQ](https://developer.intacct.com/support/faq/) ·
[XML API reference](https://developer.intacct.com/api/) ·
[Web Services sender ID](https://www.intacct.com/ia/docs/en_GB/help_action/More/Customization_and_Platform_Services/Setup/web-services-sender-id.htm) ·
[Security preferences: session time-outs](https://www-p02.intacct.com/ia/docs/en_US/help_action/Intacct_basics/Personal_preferences/security-prefs.htm)

## Publish it as a website (GitHub Pages)

The `docs/` folder runs on its own as static files. With no server behind it, each visitor's data is kept in their own browser and starts from the sample data. **Reset data** in the Demo menu starts over.

1. Push this repository to GitHub.
2. In the repository go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to *Deploy from a branch*, then pick branch **main** and folder **/docs**. Save.
4. After a minute the site is live at `https://<your-user>.github.io/<repo-name>/`.

A Pages site is public to anyone with the link, even when the repository is private (which also needs a paid GitHub plan). Keep the sample data only, and keep the demo labels on the sign-in screen and footer.

## Using your own data

The sample data lives in `docs/seed.json`. To try real orders, copy it to `data/local-seed.json`, replace the sample records, and start with:

```
python server.py --seed data/local-seed.json --reset
```

The `data/` folder is in `.gitignore`. Real customer names, POs and prices stay on your machine and never go into the repository.

## Add a test PO

**+ New test PO** in Mail creates a random PO email. To post one from a script:

```
curl -X POST http://127.0.0.1:8765/api/mail -H "Content-Type: application/json" -d "{\"from\":\"ap@lakeshorehealth.test\",\"subject\":\"PO 777\",\"body\":\"PO attached\",\"po\":{\"poNo\":\"777\",\"buyer\":\"Lakeshore Health\",\"date\":\"2026-12-10\",\"quoteRef\":\"\",\"billTo\":\"...\",\"shipTo\":\"Lakeshore Health - Dialysis Unit, 1200 Fairview St, Burlington ON L7S 1B4\",\"shipToName\":\"Lakeshore Health - Dialysis Unit\",\"notes\":\"\",\"lines\":[{\"item\":\"161-00021\",\"desc\":\"Filter\",\"qty\":2,\"unit\":\"Each\",\"price\":42}]}}"
```

## Files

```
server.py          local server: serves docs/, stores data in data/db.json
docs/index.html    page shell (docs/ is also the GitHub Pages site)
docs/seed.json     sample data
docs/style.css     styles
docs/app.js        ERP, mail, CRM, warehouse, desk and SOP checks
docs/bot.js        the automation
```
