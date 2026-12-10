-- Fotos e áudios que chegam pelo WhatsApp e Instagram: a mensagem guarda só a referência da Meta
-- (id ou endereço), para a IA ver a foto na hora de responder. A imagem não fica guardada no Helpy.
alter table public.conversation_messages add column if not exists midias jsonb;
