-- Usage history retention: the dashboard and the code default are 30 days, but the seed of
-- 046_database_settings.sql wrote 365, so every install kept a year of per-request rows (about
-- 1 KB each with their indexes; a busy gateway grows by tens of MB a day). An install that still
-- holds that untouched seed moves to the stated default; any other value was chosen and is kept.
-- Rows past the period are rolled up into the daily usage summary before they are removed, so
-- the usage totals stay.
UPDATE key_value
   SET value = '30'
 WHERE namespace = 'databaseSettings'
   AND key = 'usageHistory'
   AND value = '365';
