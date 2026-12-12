-- Rule: one user can't create two workspaces with the same name
-- ("Account team" and "account team" count as the same).
-- Different users CAN use the same name: two companies may both have an "Account team".

-- Step 1: fix data that already breaks the rule, or the unique index below
-- would fail to build. Keep the oldest workspace's name and rename later
-- copies to "Account team (2)", "Account team (3)" and so on.
-- left(..., 90) keeps the new name within the 100-character limit.
WITH ranked AS (
  SELECT id,
         row_number() OVER (PARTITION BY created_by, lower(name) ORDER BY created_at, id) AS copy_number
  FROM workspaces
)
UPDATE workspaces w
SET name = left(w.name, 90) || ' (' || r.copy_number || ')'
FROM ranked r
WHERE w.id = r.id
  AND r.copy_number > 1;

-- Step 2: the database enforces the rule from now on.
-- An index on an expression (lower(name)) makes the check ignore letter case.
CREATE UNIQUE INDEX workspaces_created_by_name_key ON workspaces (created_by, lower(name));
