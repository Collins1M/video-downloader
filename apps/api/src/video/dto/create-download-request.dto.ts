import { IsString, IsNotEmpty, MaxLength, Matches, IsOptional, IsBoolean } from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class CreateDownloadRequestDto {
  @ApiProperty({
    description: "The video page URL to download.",
    example: "https://example.com/watch?v=abc123",
    maxLength: 2048,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  url!: string;


  @ApiProperty({
    description: "The id of one of the formats returned by POST /video/analyze.",
    example: "1080p-mp4",
    maxLength: 128,
    pattern: "^[a-zA-Z0-9_-]+$",
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  @Matches(/^[a-zA-Z0-9_-]+$/, {
    message: "formatId may only contain letters, numbers, - and _",
  })
  formatId!: string;

  @ApiPropertyOptional({
    description: "True when the user confirmed the age-verification prompt returned by POST /video/analyze.",
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  ageConsent?: boolean;
}