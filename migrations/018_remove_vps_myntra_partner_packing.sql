-- Myntra Partner Portal packing now runs only from the local Windows EXE.
-- Remove the VPS-only accounts, job history, live-screen logs, and completion
-- memory.  These tables are intentionally not recreated by the application.
DROP TABLE IF EXISTS myntra_partner_packing_memory;
DROP TABLE IF EXISTS myntra_partner_packing_job_logs;
DROP TABLE IF EXISTS myntra_partner_packing_jobs;
DROP TABLE IF EXISTS myntra_partner_accounts;
