package payloads

type BodyPayload struct {
	Url      string `json:"u"`
	Referrer string `json:"r"`
	SiteID   string `json:"d"`
}

type CreateUserPayload struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type LoginPayload struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type RefreshTokenPayload struct {
	RefreshToken string `json:"refreshToken"`
}
