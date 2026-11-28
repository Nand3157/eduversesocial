alter table public.scheduled_posts
  add column media_type text not null default 'IMAGE'
  check (media_type in ('IMAGE', 'VIDEO', 'CAROUSEL', 'TEXT'));

-- Recover formats that can be inferred for posts already in the queue.
update public.scheduled_posts
set media_type = case
  when jsonb_typeof(media) = 'array' and jsonb_array_length(media) = 0 then 'TEXT'
  when jsonb_typeof(media) = 'array' and jsonb_array_length(media) > 1 then 'CAROUSEL'
  else 'IMAGE'
end;
