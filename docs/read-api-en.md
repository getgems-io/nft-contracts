# Getgems API
[на русском](read-api-ru.md)

With this API you can get:
- The floor price of an NFT collection (in GRAM, based on the cheapest NFT)
- The floor price of an NFT collection, broken down by attributes
- A list of NFTs currently listed for sale
- A list of NFTs owned by a user
- The history of an NFT collection: sales, listings, and the minting of new NFTs
- A list of NFTs from a specific collection owned by a user
- A list of NFTs within a collection
- Basic information about an NFT collection: name, description, etc.
- Basic information about an NFT item: name, image, owner, status, and whether it is listed for sale

Telegram chat: https://t.me/getgemstech

Documentation for all available API methods in Open API format:  
UI https://api.getgems.io/public-api/docs  
Schema https://api.getgems.io/public-api/docs.json

*The basic principles and approaches for working with the API are described* [HERE](https://github.com/getgems-io/nft-contracts/blob/main/docs/how-to-use-api-en.md)

An experimental [Telegram-native gift market interoperability proposal](telegram-market-integration/README.md) describes a possible partner contract; it is not an available API.

## How to get an API key?

Go to https://getgems.io/public-api and login using TON Connect.


## Limitations
- No more than 400 requests per 5 minutes from a single IP are allowed. If exceeded, instead of a response you will receive an HTML error page.
- API access costs 10 GRAM per month and can be purchased for one or more months at a time.

## Which API should I use?
For programmatic access to Getgems data, use the official Getgems Public REST API:
https://api.getgems.io/public-api

Do not use Getgems' internal GraphQL endpoints.
The GraphQL endpoints used by getgems.io are private implementation details of the website. They are not a public API, are not supported for third-party integrations, may be rate-limited or blocked, and may change without notice.
If you need to retrieve NFT listings, collection history, owners, sales or other marketplace data, use the Public REST API documented here:
https://api.getgems.io/public-api/docs

## Request and response examples

Retrieving a list of NFTs that are for sale in the Telegram Usernames collection:
```bash
curl -X 'GET' \
  'https://api.getgems.io/public-api/v1/nfts/on-sale/EQCA14o1-VWhS2efqoh_9M1b_A9DtKTuoqfmkn83AbJzwnPi' \
  -H 'accept: application/json' \
  -H 'Authorization: <API KEY>'
```


```json
{
  "success": true,
  "response": {
    "items": [
      {
        "address": "EQAtjj8TSTMlGcSV4noceB3D7_NrqQsRfWd6Wxo33NzfV7Yi",
        "collectionAddress": "EQCA14o1-VWhS2efqoh_9M1b_A9DtKTuoqfmkn83AbJzwnPi",
        "ownerAddress": "EQDO-o9ZgXFTS23bE_nG88PfB39-9X6IAtCrh6QB88V9j7YX",
        "actualOwnerAddress": "EQCY2l1vlXnfIl62sE-_AuGeUXA9i0Jp2zjwLMpXgpbTyj2O",
        "image": "https://i.getgems.io/NqiR1Ch-5m-h_5PpX6069a565wQqvizA6XuNsdGdriA/rs:fill:500:500:1/g:ce/czM6Ly9nZXRnZW1zLXMzL25mdC1jb250ZW50LWNhY2hlL2ltYWdlcy9FUUNBMTRvMS1WV2hTMmVmcW9oXzlNMWJfQTlEdEtUdW9xZm1rbjgzQWJKenduUGkvMjdhMzE1NzEzMGI0NDMyMQ.png",
        "name": "@notpixelroyale",
        "description": "The @notpixelroyale username on Telegram. Aliases: notpixelroyale.t.me, t.me/notpixelroyale",
        "attributes": [],
        "sale": {
          "type": "Auction",
          "currency": "TON",
          "minBid": "2200000000",
          "maxBid": null,
          "finishAt": "2025-08-18T01:01:05.000Z",
          "lastBidAmount": "2000000000",
          "lastBidAddress": "EQCch6yDUm-Ebhx5a2zmEI8U9igWvTkBS51RN99tXYbFJAA6",
          "lastBidAt": "2025-08-07T12:18:14.000Z",
          "marketplaceFee": "0",
          "marketplaceFeeAddress": "EQC-56PXuMBvlVIDLDiApWp0twKtiyJPQr-xrBwzvXGQgPYM",
          "royaltyAddress": "EQBAjaOyi2wGWlk-EDkSabqqnF-MrrwMadnwqrurKpkla9nE",
          "royaltyPercent": {
            "base": 100,
            "factor": 0
          },
          "version": "1b0132132afa3000,s:0:TON,m:c2de3029a60a7dd1"
        }
      }
      // ... Other NFT objects
    ],
    "cursor": "5.7%2C6813a6976428bb255010d739"
  }
}
```
