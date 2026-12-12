-- Runs only the first time the Postgres container starts with an empty volume.
-- Creates a separate database for automated tests, so tests never touch dev data.
CREATE DATABASE docqa_test;
