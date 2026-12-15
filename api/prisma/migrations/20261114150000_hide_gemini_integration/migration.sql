-- Hide the Gemini integration from users (kept, not removed): OpenAI is the recommended AI
-- translation provider. Admins still see it, and existing Gemini keys keep working.
-- (Was appended to 20261114140000_add_openai_translation_provider after that migration had
-- already been applied, so it never ran and broke that migration's checksum.)
UPDATE "integration_targets" SET "is_visible" = false, "updated_at" = NOW()
WHERE "integration_type" = 'GEMINI';
