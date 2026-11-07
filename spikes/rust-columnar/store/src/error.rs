use std::fmt;

/// Errors keep Go's categories: ErrCorrupt (log), ErrPartCorrupt (derived), ErrInvalidEvent.
#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// The log is damaged: must not be repaired silently.
    Corrupt(String),
    /// A derived file failed validation; Repair rebuilds it.
    PartCorrupt(String),
    InvalidEvent(String),
    Io(std::io::ErrorKind, String),
    Msg(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn msg(s: impl Into<String>) -> Error {
        Error::Msg(s.into())
    }
    pub fn corrupt(s: impl Into<String>) -> Error {
        Error::Corrupt(s.into())
    }
    pub fn part(s: impl Into<String>) -> Error {
        Error::PartCorrupt(s.into())
    }
    pub fn is_not_found(&self) -> bool {
        matches!(self, Error::Io(std::io::ErrorKind::NotFound, _))
    }
    pub fn is_corrupt(&self) -> bool {
        matches!(self, Error::Corrupt(_))
    }
    pub fn is_part_corrupt(&self) -> bool {
        matches!(self, Error::PartCorrupt(_))
    }
    /// Prefixes the message, keeping the category (Go's fmt.Errorf("...: %w")).
    pub fn ctx(self, c: impl fmt::Display) -> Error {
        match self {
            Error::Corrupt(s) => Error::Corrupt(format!("{c}: {s}")),
            Error::PartCorrupt(s) => Error::PartCorrupt(format!("{c}: {s}")),
            Error::InvalidEvent(s) => Error::InvalidEvent(format!("{c}: {s}")),
            Error::Io(k, s) => Error::Io(k, format!("{c}: {s}")),
            Error::Msg(s) => Error::Msg(format!("{c}: {s}")),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Corrupt(s) => write!(f, "log corrupt: {s}"),
            Error::PartCorrupt(s) => write!(f, "part corrupt: {s}"),
            Error::InvalidEvent(s) => write!(f, "invalid event: {s}"),
            Error::Io(_, s) => write!(f, "{s}"),
            Error::Msg(s) => write!(f, "{s}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Error {
        Error::Io(e.kind(), e.to_string())
    }
}

/// errors.Join: the first error, if any.
pub fn join<T>(rs: Vec<Result<T>>) -> Result<Vec<T>> {
    let mut out = Vec::with_capacity(rs.len());
    for r in rs {
        out.push(r?);
    }
    Ok(out)
}
