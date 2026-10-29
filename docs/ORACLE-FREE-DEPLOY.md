# Deploy on Oracle Cloud Always Free (step-by-step)

You already have Oracle login. Use an **Ampere A1** VM (ARM) with **at least 2–4 GB RAM**.
Do **not** use the tiny AMD “Micro” shape (1 GB) — Chrome will crash.

## 1) Create the free VM

1. Open [Oracle Cloud Console](https://cloud.oracle.com) → sign in  
2. **Compute → Instances → Create instance**  
3. Settings:
   - **Name:** `flipkart-scraper`
   - **Image:** Canonical Ubuntu 22.04 (aarch64)  
   - **Shape:** **VM.Standard.A1.Flex** (Ampere)  
     - OCPUs: `2`  
     - RAM: `12` GB (or at least `4` GB)  
   - **SSH key:** paste your public key (or generate and download private key)  
   - **VCN:** default is fine  
4. Create instance → wait until **Running**  
5. Copy the **Public IP**

### Open port 8080 in Oracle (required)

1. Instance → **Subnet** → **Security List** (default)  
2. **Add Ingress Rules**:
   - Source: `0.0.0.0/0`
   - IP Protocol: TCP  
   - Destination Port: `8080`  
3. Keep SSH `22` open (already there)

## 2) SSH into the VM

On your Windows PC (PowerShell), from the folder with your `.key` / `.pem`:

```powershell
ssh -i "C:\path\to\your-oracle-key.key" ubuntu@YOUR_PUBLIC_IP
```

(If Ubuntu username differs, try `opc`.)

## 3) Upload the app from your PC

On your **Windows** PC (new PowerShell window), from the project folder:

```powershell
$IP = "YOUR_PUBLIC_IP"
$KEY = "C:\path\to\your-oracle-key.key"

ssh -i $KEY ubuntu@$IP "sudo mkdir -p /opt/flipkart-scraper && sudo chown ubuntu:ubuntu /opt/flipkart-scraper"

scp -i $KEY -r src public migrations scripts package.json package-lock.json .env.example ubuntu@${IP}:/opt/flipkart-scraper/
```

## 4) Run setup on the VM

```bash
cd /opt/flipkart-scraper
sudo bash scripts/oracle-setup.sh
```

Then set Flipkart login:

```bash
nano /opt/flipkart-scraper/.env
# set FLIPKART_EMAIL and FLIPKART_PASSWORD
sudo systemctl restart flipkart-scraper
```

## 5) Open the app

Browser:

```text
http://YOUR_PUBLIC_IP:8080
```

Login with admin from `.env` (`ADMIN_EMAIL` / `ADMIN_PASSWORD`).

## Useful commands

```bash
sudo systemctl status flipkart-scraper
sudo journalctl -u flipkart-scraper -f
sudo systemctl restart flipkart-scraper
```

## Notes

- **Cost:** Always Free Ampere quota (stay within free limits) → **₹0**  
- Flipkart may ask for **OTP** more often from a cloud IP — use the app OTP screen  
- Prefer **one scrape at a time**; VM needs enough RAM for Chromium  
- To stop public access later, remove the `8080` ingress rule or put nginx + basic auth in front  

## If shape A1 is “out of capacity”

Try another **Availability Domain** in the same region, or region **ap-mumbai-1** / **ap-hyderabad-1** if available on your tenancy.
