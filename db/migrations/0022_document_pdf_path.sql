-- 0022: the file behind an issued document's PDF, for the staff PDF link function (Playbook 7.x "Download PDF", 9.x "view and download PDFs work in every mode").
--
-- Until now staff could learn only whether a PDF was ready (document_pdf_status). The staff PDF link edge function needs the file path so it can
-- sign a link of 10 minutes or less. This function answers with the path only for a person who could open that document in the app, and only for
-- an active account. It works in every subscription state because downloading is a read (reads never call the access gate).
--
-- It changes nothing: no audit row, no counter, no snapshot. A person without rights to the document and an unknown document get the same answer.

create function document_pdf_path(p_document_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare d documents%rowtype; p document_pdfs%rowtype;
begin
  if auth.uid() is null then raise exception 'CAPABILITY_DENIED' using errcode = '42501'; end if;
  -- can_read_document lets the creator of a document in; a deactivated creator must not get in with a session that is still alive
  if not exists (select 1 from profiles where user_id = auth.uid() and active) or not can_read_document(p_document_id) then
    raise exception 'DOCUMENT_NOT_FOUND' using errcode = 'P0001';
  end if;
  select * into d from documents where id = p_document_id;
  select * into p from document_pdfs where document_id = p_document_id;
  if not found then raise exception 'PDF_NOT_READY' using errcode = 'P0001'; end if;
  return jsonb_build_object('storage_path', p.storage_path, 'number', d.number, 'status', d.status);
end $$;

revoke all on function document_pdf_path(uuid) from public, anon;
grant execute on function document_pdf_path(uuid) to authenticated;
