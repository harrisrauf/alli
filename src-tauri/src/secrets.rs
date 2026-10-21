//! API-key storage. The only module allowed to touch the OS credential store
//! (sanctioned seam F1): keys never reach the webview, the database, or logs.

const SERVICE: &str = "com.alli.app";

fn entry(provider_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, provider_id)
        .map_err(|err| format!("credential store error: {err}"))
}

pub fn set_api_key(provider_id: &str, key: &str) -> Result<(), String> {
    entry(provider_id)?
        .set_password(key)
        .map_err(|err| format!("could not store the key: {err}"))
}

pub fn get_api_key(provider_id: &str) -> Result<Option<String>, String> {
    match entry(provider_id)?.get_password() {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!("could not read the key: {err}")),
    }
}

pub fn delete_api_key(provider_id: &str) -> Result<(), String> {
    match entry(provider_id)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!("could not remove the key: {err}")),
    }
}
