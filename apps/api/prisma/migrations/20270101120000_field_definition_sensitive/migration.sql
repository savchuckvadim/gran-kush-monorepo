-- Sensitive questionnaire fields (TASK-825): a club marks a custom field as sensitive, and the API
-- keeps its values in `field_values.value_json` as a ciphertext of the portal data key
-- (`pc1.…`, a JSON string). The flag itself is plain: search and filters skip such fields by it.
--
-- Existing fields stay open; values are encrypted when a club turns the flag on.

ALTER TABLE "field_definitions" ADD COLUMN "sensitive" BOOLEAN NOT NULL DEFAULT false;
