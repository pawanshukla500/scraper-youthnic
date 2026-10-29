# Create Always Free VM using Oracle Cloud Shell

Use this when the Console says **Out of capacity** — Cloud Shell can try **all Availability Domains** automatically.

## 1) Open Cloud Shell

1. Sign in to [cloud.oracle.com](https://cloud.oracle.com)
2. Top-right → **Cloud Shell** icon (`>_`)
3. Wait until the prompt appears

Set region (Mumbai first):

```bash
oci session region set --region-id ap-mumbai-1
# or Hyderabad if Mumbai is full:
# oci session region set --region-id ap-hyderabad-1
```

(If that command fails, use the region picker in the Console header before opening Cloud Shell.)

## 2) Upload / paste the script

### Option A — upload from your PC
Cloud Shell menu **☰ → Upload** → select:

`scripts/oci-create-free-vm.sh`

Then:

```bash
cd ~
chmod +x oci-create-free-vm.sh
bash oci-create-free-vm.sh
```

### Option B — create file in Cloud Shell

```bash
nano oci-create-free-vm.sh
# paste the full script, Ctrl+O Enter, Ctrl+X
chmod +x oci-create-free-vm.sh
bash oci-create-free-vm.sh
```

## 3) What the script does

- Creates VCN + **public** subnet + Internet Gateway
- Opens **SSH 22** and **8080**
- Finds **Ubuntu 22.04 aarch64** image
- Launches **VM.Standard.A1.Flex** (2 OCPU / 12 GB) — Always Free shape
- Tries **AD-1, AD-2, AD-3** until one works
- Assigns a **public IP**
- Generates an SSH key in `~/flipkart-oci-keys/`

## 4) After success

Download the private key:

Cloud Shell **☰ → Download** → `flipkart-oci-keys/id_rsa`

On your Windows PC:

```powershell
ssh -i C:\Users\shukl\Desktop\id_rsa ubuntu@PUBLIC_IP
```

Then upload the app and run setup (see `docs/ORACLE-FREE-DEPLOY.md`).

## 5) If still “Out of capacity”

```bash
# Switch Cloud Shell region to Hyderabad and re-run
# (use Console region menu → Hyderabad, reopen Cloud Shell)
bash oci-create-free-vm.sh
```

Or wait a few hours and retry Mumbai.

## Useful checks

```bash
oci compute instance list --compartment-id $OCI_TENANCY --query "data[*].{name:\"display-name\",state:\"lifecycle-state\",id:id}" --output table
```
