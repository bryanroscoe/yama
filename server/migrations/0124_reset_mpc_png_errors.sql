-- Reset MPC proxy images that failed permanently before PNG decoding was enabled in Cargo.toml,
-- so scan_mpc re-embeds them automatically on startup.
UPDATE mpc_embeddings
   SET tries = 0, error = NULL, failed_at = NULL
 WHERE vec IS NULL AND error LIKE '%Png is not supported%';
