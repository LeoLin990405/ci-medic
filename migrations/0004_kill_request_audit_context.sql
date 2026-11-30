-- Preserve the original operator audit identity across kill retries and crash recovery.
-- Nullable columns keep older registered requests readable; a retry may fill missing context
-- only while that request is still registered and before its first effect transaction.
ALTER TABLE kill_requests ADD COLUMN request_role text;
ALTER TABLE kill_requests ADD COLUMN request_action text;
