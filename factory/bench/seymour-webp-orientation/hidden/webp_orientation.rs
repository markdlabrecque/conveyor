
// Hidden check, written from the delivered change of the ticket "WebP with EXIF orientation is measured turned but shown
// unturned": browsers show a WebP unturned whatever its EXIF says, so an uploaded WebP is measured, stored and copied
// unturned. The fixture is the repository's own: 400x225 pixels, EXIF orientation asking for a quarter turn.
#[laravel::test]
async fn hidden_a_webp_with_an_exif_turn_is_measured_stored_and_copied_unturned(
    app: Application,
) -> laravel::Result<()> {
    const WEBP: &str = "tests/fixtures/phone-gps-turned-400x225.webp";
    let disk = storage::fake("public")?;
    let original = fs::read(WEBP)?;
    assert_eq!(decoded(&original)?.0, Orientation::Rotate90);

    upload(&app, Attachment::from_path(WEBP), &[]).await?.assert_created();

    let media = Media::query().first_or_fail().await?;
    assert_eq!((media.width, media.height), (400, 225));
    let (stored_turn, _) = decoded(&disk.get(&media.path).await?)?;
    assert_eq!(stored_turn, Orientation::NoTransforms);

    app.job(app::jobs::make_variants::MakeVariants { media: media.clone() }).await.assert_succeeded();
    let variants = Media::find_or_fail(media.id).await?.variants.0;
    assert_eq!(variants.keys().copied().collect::<Vec<_>>(), [320]);
    let copy = image::load_from_memory(&disk.get(&variants[&320]).await?)?;
    assert_eq!((copy.width(), copy.height()), (320, 180));
    Ok(())
}
