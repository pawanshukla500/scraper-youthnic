Flipkart Offer Scraper — Portable (no Node.js install needed)
==============================================================

WHAT THIS IS
  A folder you copy to any Windows PC on the same office LAN.
  Node.js is already inside "runtime\" — users do NOT install Node.

REQUIREMENTS ON THE PC
  1. Windows 10/11 64-bit
  2. Google Chrome installed (normal Chrome is fine)
  3. Network access to your Postgres (e.g. 192.168.1.40)

FIRST TIME SETUP
  1. Unzip / copy this whole folder anywhere (Desktop is fine)
  2. Double-click Configure.bat
  3. Set in app\.env:
       DATABASE_URL=postgresql://USER:PASS@192.168.1.40:5432/Flipkart%20Scaping%20Tool
       FLIPKART_EMAIL=...
       FLIPKART_PASSWORD=...
  4. Double-click Start.bat
  5. Open http://localhost:8080  (or the LAN IP printed by Start.bat)
  6. Login (default admin is in .env / README of the project)

TEAM USE
  Only ONE PC should run Start.bat (the host).
  Other teammates open the printed http://LAN-IP:8080 in their browser.
  They install nothing.

STOP
  Double-click Stop.bat  (or close the scraper window)

NOTES
  - Cloud Run / GCP is NOT required
  - Do not put this package on a public internet server without auth review
  - Keep the host PC on while the team uses it
